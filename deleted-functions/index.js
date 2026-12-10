const functions = require("firebase-functions");
const admin = require("firebase-admin");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");

admin.initializeApp();

// Helper to gather all known tokens (supports both fcmToken field and fcmTokens subcollection)
async function getAllUserTokens() {
  const tokens = new Set();
  const usersSnap = await admin.firestore().collection("users").get();
  for (const doc of usersSnap.docs) {
    const data = doc.data() || {};
    if (data.fcmToken) tokens.add(data.fcmToken);
    const tokenSnap = await doc.ref.collection("fcmTokens").get();
    tokenSnap.forEach((d) => tokens.add(d.id));
  }
  return Array.from(tokens);
}

async function saveNotificationToAllUsers(notificationPayload) {
  const usersSnap = await admin.firestore().collection("users").get();
  const writes = usersSnap.docs.map((doc) =>
    doc.ref.collection("notifications").add(notificationPayload).catch((err) => {
      console.error(`Error saving notification for ${doc.id}`, err);
    }),
  );
  await Promise.all(writes);
}

// v2 Firestore trigger for chat notifications
exports.sendChatNotification = onDocumentCreated("chats/{chatId}/messages/{messageId}", async (event) => {
  console.log("New chat message detected, preparing notification.");

  const snap = event.data;
  if (!snap) {
    console.log("No data associated with the event. Exiting.");
    return;
  }

  const message = snap.data();
  const senderId = message.senderId;
  const senderName = message.senderName || "A new message";

  const chatDoc = await admin.firestore().collection("chats").doc(event.params.chatId).get();
  if (!chatDoc.exists) {
    console.log(`Chat ${event.params.chatId} missing, cannot resolve recipient.`);
    return;
  }
  const chatData = chatDoc.data() || {};
  const userId = chatData.userId;
  const advisorId = chatData.advisorId;

  const recipientId = senderId === userId ? advisorId : userId;
  if (!recipientId) {
    console.log("Could not resolve recipient from chat document.");
    return;
  }

  const userDocRef = admin.firestore().collection("users").doc(recipientId);
  const userDoc = await userDocRef.get();

  if (!userDoc.exists) {
    console.log(`Recipient user document not found for ID: ${recipientId}`);
    return;
  }

  const notificationPayload = {
    title: `New Message from ${senderName}`,
    body: message.text || "You have received a new message.",
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    isRead: false,
    type: "chat",
    chatId: event.params.chatId,
  };

  await userDocRef.collection("notifications").add(notificationPayload);
  console.log(`Chat notification saved for user: ${recipientId}`);

  const tokens = new Set();
  const userData = userDoc.data() || {};
  if (userData.fcmToken) tokens.add(userData.fcmToken);
  const tokenSnap = await userDocRef.collection("fcmTokens").get();
  tokenSnap.forEach((d) => tokens.add(d.id));
  const tokenList = Array.from(tokens);

  if (!tokenList.length) {
    console.log(`FCM token not found for ${recipientId}. Cannot send push notification.`);
    return;
  }

  const pushPayload = {
    notification: {
      title: notificationPayload.title,
      body: notificationPayload.body,
    },
    data: {
      type: "chat",
      chatId: event.params.chatId,
    },
  };

  try {
    await admin.messaging().sendEachForMulticast({ tokens: tokenList, ...pushPayload });
    console.log(`Push notification sent successfully to ${recipientId}`);
  } catch (error) {
    console.error(`Error sending push notification to ${recipientId}:`, error);
  }
});

// v2 scheduled function for appointment reminders
exports.scheduleAppointmentReminders = onSchedule("every 15 minutes", async (event) => {
  console.log("Running scheduled appointment reminders...");

  const now = new Date();
  const thirtyMinutesFromNow = new Date(now.getTime() + 30 * 60 * 1000);

  const query = admin
    .firestore()
    .collection("scheduled_calls")
    .where("scheduledAt", ">=", now)
    .where("scheduledAt", "<=", thirtyMinutesFromNow)
    .where("status", "==", "pending");

  const appointments = await query.get();

  if (appointments.empty) {
    console.log("No upcoming appointments to remind.");
    return;
  }

  for (const doc of appointments.docs) {
    const appointment = doc.data();
    const scheduledAt = appointment.scheduledAt.toDate();
    const minutesUntil = Math.floor((scheduledAt.getTime() - now.getTime()) / 1000 / 60);
    const userId = appointment.userId;

    const remindersSent = appointment.remindersSent || {};
    let reminderToSend = null;

    if (minutesUntil <= 0 && !remindersSent["0"]) {
      reminderToSend = { key: "0", body: "Your appointment is starting now." };
    } else if (minutesUntil <= 15 && !remindersSent["15"]) {
      reminderToSend = { key: "15", body: `Your appointment is in 15 minutes.` };
    } else if (minutesUntil <= 30 && !remindersSent["30"]) {
      reminderToSend = { key: "30", body: `Your appointment is in 30 minutes.` };
    }

    if (!reminderToSend) {
      continue; // No new reminder needed for this appointment at this time
    }

    const userDocRef = admin.firestore().collection("users").doc(userId);
    const userDoc = await userDocRef.get();

    if (!userDoc.exists || !userDoc.data().fcmToken) {
      console.log(`FCM token not found for user: ${userId}`);
      continue;
    }

    const notificationPayload = {
      title: "Appointment Reminder",
      body: reminderToSend.body,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      isRead: false,
      type: "appointment_reminder",
    };

    await userDocRef.collection("notifications").add(notificationPayload);
    console.log(`${reminderToSend.key}-minute reminder saved for user: ${userId}`);

    const pushPayload = { notification: { title: "Appointment Reminder", body: reminderToSend.body } };
    try {
      await admin.messaging().sendToDevice(userDoc.data().fcmToken, pushPayload);
      console.log(`${reminderToSend.key}-minute reminder sent to user: ${userId}`);
      await doc.ref.update({ [`remindersSent.${reminderToSend.key}`]: true });
    } catch (error) {
      console.error(`Error sending ${reminderToSend.key}-minute reminder to ${userId}:`, error);
    }
  }
});

// Notify all users when a new article is created
exports.onArticleCreated = onDocumentCreated("articles/{id}", async (event) => {
  const data = event.data?.data() || {};
  const title = data.title || "New article available";
  const body = "Check out the latest article in the app.";

  const notificationPayload = {
    title,
    body,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    isRead: false,
    type: "article",
    articleId: event.params.id,
  };

  await saveNotificationToAllUsers(notificationPayload);
  const tokens = await getAllUserTokens();
  if (!tokens.length) return;

  await admin.messaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: { type: "article", articleId: event.params.id },
  });
});

// Notify all users when new education content is created
exports.onEducationContentCreated = onDocumentCreated("educationContent/{id}", async (event) => {
  const data = event.data?.data() || {};
  const title = data.title || "New education content";
  const body = "Open the app to learn more.";

  const notificationPayload = {
    title,
    body,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    isRead: false,
    type: "education",
    contentId: event.params.id,
  };

  await saveNotificationToAllUsers(notificationPayload);
  const tokens = await getAllUserTokens();
  if (!tokens.length) return;

  await admin.messaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: { type: "education", contentId: event.params.id },
  });
});

// Daily scheduled function to check for 40-day milestones and send recurring notifications
exports.sendDisputeResultNotifications = onSchedule(
  {
    schedule: "every day 09:00", // Runs daily at 9:00 AM
    timeoutSeconds: 540,
    memory: "256MB",
  },
  async (context) => {
    console.log("Running 40-day dispute result notification check...");

    try {
      const usersSnap = await admin.firestore().collection("users").get();
      const now = new Date();
      const notificationsToSend = [];

      for (const userDoc of usersSnap.docs) {
        const userData = userDoc.data() || {};
        const userId = userDoc.id;

        // Check if user has completed documents
        if (!userData.documentsCompleted) {
          console.log(`User ${userId} has not completed documents, skipping.`);
          continue;
        }

        // Check creation timestamp or documents completed timestamp
        const createdAt = userData.createdAt ? userData.createdAt.toDate() : null;
        const docCompletedAt = userData.documentsCompletedAt
          ? userData.documentsCompletedAt.toDate()
          : userData.updatedAt
            ? userData.updatedAt.toDate()
            : null;

        const baseDate = docCompletedAt || createdAt;

        if (!baseDate) {
          console.log(`No date found for user ${userId}, skipping.`);
          continue;
        }

        // Calculate which 40-day cycle we're in
        const daysSinceBase = Math.floor((now.getTime() - baseDate.getTime()) / (1000 * 60 * 60 * 24));
        const currentCycle = Math.floor(daysSinceBase / 40);

        // Only proceed if at least 40 days have passed (currentCycle >= 1)
        if (currentCycle < 1) {
          console.log(`User ${userId} has not reached 40-day milestone yet (${daysSinceBase} days). Skipping.`);
          continue;
        }

        // Check if notification for THIS cycle has already been sent
        const sentNotifications = await userDoc.ref
          .collection("notifications")
          .where("type", "==", "dispute_result_reminder")
          .where("cycle", "==", currentCycle)
          .get();

        if (sentNotifications.empty) {
          notificationsToSend.push({
            userId,
            userDocRef: userDoc.ref,
            fcmToken: userData.fcmToken,
            userName: userData.name || "User",
            cycle: currentCycle,
            daysSinceBase,
          });
        } else {
          console.log(`40-day notification (cycle ${currentCycle}) already sent to user ${userId}, skipping.`);
        }
      }

      console.log(`Found ${notificationsToSend.length} users to notify.`);

      // Send notifications
      for (const notification of notificationsToSend) {
        const notificationPayload = {
          title: "Your Disputes Have Been Updated",
          body: "Check the status of your credit disputes. Your results are now available.",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          isRead: false,
          type: "dispute_result_reminder",
          cycle: notification.cycle,
          daysElapsed: notification.daysSinceBase,
          actionUrl: "/disputes/results",
        };

        try {
          // Save to user's notifications subcollection
          await notification.userDocRef
            .collection("notifications")
            .add(notificationPayload);

          // Send push notification if FCM token exists
          if (notification.fcmToken) {
            const pushPayload = {
              notification: {
                title: notificationPayload.title,
                body: notificationPayload.body,
              },
              data: {
                type: "dispute_result_reminder",
                actionUrl: "/disputes/results",
              },
            };

            await admin.messaging().sendToDevice(notification.fcmToken, pushPayload);
            console.log(
              `40-day dispute notification sent to user: ${notification.userId}`,
            );
          } else {
            console.log(
              `No FCM token found for user ${notification.userId}, saved to notifications only.`,
            );
          }
        } catch (error) {
          console.error(
            `Error sending notification to user ${notification.userId}:`,
            error,
          );
        }
      }

      console.log(
        `Completed sending ${notificationsToSend.length} 40-day dispute notifications.`,
      );
    } catch (error) {
      console.error("Error in sendDisputeResultNotifications:", error);
      throw error;
    }
  },
);

// Import and export the credit report extraction function
const { extractCreditReportOnUpload } = require("./extractCreditReport");
exports.extractCreditReportOnUpload = extractCreditReportOnUpload;
