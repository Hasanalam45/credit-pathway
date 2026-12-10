/**
 * Cloud Function to handle PDF upload and automatic data extraction
 * 
 * When a user uploads a PDF to Firebase Storage, this function:
 * 1. Downloads the PDF temporarily
 * 2. Calls Python script to extract data
 * 3. Saves extracted data to Firestore
 * 4. Triggers home screen update
 * 
 * Deploy with:
 *   firebase deploy --only functions:extractCreditReportOnUpload
 */

const functions = require("firebase-functions");
const admin = require("firebase-admin");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

// Don't call initializeApp() here - it's called in index.js
// admin.initializeApp();

/**
 * Triggered when a PDF is uploaded to credit_reports/{uid}/
 */
exports.extractCreditReportOnUpload = functions.storage.object().onFinalize(
  async (object) => {
    const filePath = object.name;

    // Only process credit_reports/* files
    if (!filePath.includes("credit_reports/")) {
      return null;
    }

    const uid = extractUidFromPath(filePath);
    if (!uid) {
      console.log("Could not extract UID from path:", filePath);
      return null;
    }

    try {
      console.log(`🔄 Processing credit report for user: ${uid}`);

      // Download PDF to temporary location
      const bucket = admin.storage().bucket();
      const tempFilePath = path.join(os.tmpdir(), `credit_report_${Date.now()}.pdf`);

      await bucket.file(filePath).download({ destination: tempFilePath });
      console.log(`✅ Downloaded PDF to: ${tempFilePath}`);

      // Call Python extraction script
      const extractedData = await callPythonExtraction(tempFilePath, uid);
      console.log("✅ Extraction complete");

      // Save to Firestore
      await saveCreditDataToFirestore(uid, extractedData);
      console.log("✅ Saved to Firestore");

      // Update user status
      await updateUserStatus(uid, "completed");

      // Clean up temp file
      fs.unlinkSync(tempFilePath);

      console.log(`✅ Complete for user: ${uid}`);
      return { success: true, uid };
    } catch (error) {
      console.error(`❌ Error processing credit report:`, error);
      await updateUserStatus(uid, "failed", error.message);
      return { success: false, error: error.message };
    }
  },
);

/**
 * Extract UID from Storage path
 * Path format: credit_reports/{uid}_{timestamp}
 */
function extractUidFromPath(filePath) {
  const match = filePath.match(/credit_reports\/(.+?)_\d+/);
  return match ? match[1] : null;
}

/**
 * Call the Python extraction script
 */
function callPythonExtraction(pdfPath, uid) {
  return new Promise((resolve, reject) => {
    const pythonScript = path.join(__dirname, "extract_home_data_from_pdf.py");
    const outputPath = path.join(os.tmpdir(), `home_data_${uid}.json`);

    // Get API key from environment or use default
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      reject(new Error("GEMINI_API_KEY environment variable not set and no default provided"));
      return;
    }

    const pythonProcess = spawn("python3", [
      pythonScript,
      "--pdf", pdfPath,
      "--uid", uid,
      "--out", outputPath,
      "--model", "gemini-2.5-flash",
      "--delete-upload",
      "--api-key", apiKey,
    ]);

    let output = "";
    let errorOutput = "";

    pythonProcess.stdout.on("data", (data) => {
      output += data.toString();
      console.log("[Python]:", data.toString().trim());
    });

    pythonProcess.stderr.on("data", (data) => {
      errorOutput += data.toString();
      console.error("[Python Error]:", data.toString().trim());
    });

    pythonProcess.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Python script failed with code ${code}: ${errorOutput}`));
        return;
      }

      // Read the generated JSON
      try {
        const jsonData = JSON.parse(fs.readFileSync(outputPath, "utf-8"));
        fs.unlinkSync(outputPath); // Clean up
        resolve(jsonData);
      } catch (e) {
        reject(new Error(`Failed to parse JSON output: ${e.message}`));
      }
    });

    pythonProcess.on("error", (error) => {
      reject(new Error(`Failed to spawn Python process: ${error.message}`));
    });
  });
}

/**
 * Save extracted data to Firestore
 */
async function saveCreditDataToFirestore(uid, extractedData) {
  const batch = admin.firestore().batch();

  // 1. Save HomeData
  const homeDataRef = admin
    .firestore()
    .collection("users")
    .doc(uid)
    .collection("homeData")
    .doc("current");

  batch.set(homeDataRef, {
    ...extractedData,
    extractedAt: admin.firestore.FieldValue.serverTimestamp(),
    source: "python-extraction",
  });

  // 2. Create disputes from collections
  const disputes = extractedData.collections || [];
  for (const collection of disputes) {
    const disputeId = `dispute_${collection.collectionId}`;
    const disputeRef = admin
      .firestore()
      .collection("users")
      .doc(uid)
      .collection("disputes")
      .doc(disputeId);

    batch.set(disputeRef, {
      id: disputeId,
      originalCreditor: collection.originalCreditor,
      collectionAgency: collection.collectionAgency,
      originalAmount: collection.originalAmount,
      currentBalance: collection.currentBalance,
      status: collection.status,
      dateReported: collection.dateReported,
      dateOfFirstDelinquency: collection.dateOfFirstDelinquency,
      eligible: collection.eligible,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      dispute_status: "pending",
    });
  }

  // 3. Update user document with summary
  const userRef = admin.firestore().collection("users").doc(uid);
  batch.update(userRef, {
    creditScore: extractedData.creditScore || 0,
    totalDebt: extractedData.totalDebt || 0,
    utilizationRate: extractedData.utilizationRate || 0,
    openAccounts: extractedData.openAccounts || 0,
    negativeItems: extractedData.negativeItems || 0,
    creditReportExtractedAt: admin.firestore.FieldValue.serverTimestamp(),
    hasHomeData: true,
  });

  await batch.commit();
}

/**
 * Update extraction status in user document
 */
async function updateUserStatus(uid, status, errorMessage = null) {
  const updates = {
    extractionStatus: status,
    extractionStatusUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  if (errorMessage) {
    updates.extractionError = errorMessage;
  }

  await admin.firestore().collection("users").doc(uid).update(updates);
}

/**
 * Manual trigger to re-extract from an uploaded PDF
 * Call via: firebase functions:call reExtractCreditReport --data '{"uid":"user123"}'
 */
exports.reExtractCreditReport = functions.https.onCall(
  async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError(
        "unauthenticated",
        "User must be authenticated",
      );
    }

    const uid = data.uid || context.auth.uid;

    try {
      // Get the credit report URL from user doc
      const userDoc = await admin
        .firestore()
        .collection("users")
        .doc(uid)
        .get();

      const creditReportUrl = userDoc.data()?.creditReportUrl;
      if (!creditReportUrl) {
        throw new Error("No credit report URL found for this user");
      }

      // Download from URL
      const tempPath = path.join(os.tmpdir(), `credit_report_${uid}.pdf`);
      const https = require("https");

      await new Promise((resolve, reject) => {
        const file = fs.createWriteStream(tempPath);
        https.get(creditReportUrl, (response) => {
          response.pipe(file);
          file.on("finish", () => {
            file.close();
            resolve();
          });
        }).on("error", reject);
      });

      // Extract
      const extractedData = await callPythonExtraction(tempPath, uid);

      // Save
      await saveCreditDataToFirestore(uid, extractedData);
      await updateUserStatus(uid, "completed");

      // Cleanup
      fs.unlinkSync(tempPath);

      return {
        success: true,
        message: "Re-extraction completed",
        creditScore: extractedData.creditScore,
        totalDebt: extractedData.totalDebt,
      };
    } catch (error) {
      console.error("Re-extraction error:", error);
      await updateUserStatus(uid, "failed", error.message);
      throw new functions.https.HttpsError(
        "internal",
        `Re-extraction failed: ${error.message}`,
      );
    }
  },
);
