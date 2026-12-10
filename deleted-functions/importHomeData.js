/**
 * Cloud Function to import HomeData JSON into Firestore
 * 
 * Deploy with:
 *   firebase deploy --only functions:importHomeData
 * 
 * Use:
 *   curl -X POST https://your-region-your-project.cloudfunctions.net/importHomeData \
 *     -H "Authorization: Bearer $(gcloud auth application-default print-access-token)" \
 *     -H "Content-Type: application/json" \
 *     -d @home_data.json
 */

const functions = require("firebase-functions");
const admin = require("firebase-admin");

admin.initializeApp();

exports.importHomeData = functions.https.onRequest(
  {cors: true},
  async (req, res) => {
    try {
      // Get user from request (should be authenticated)
      const uid = req.body.uid || req.query.uid;
      
      if (!uid) {
        return res.status(400).json({error: "Missing uid parameter"});
      }

      // Verify user is authenticated
      if (!req.headers.authorization) {
        return res.status(401).json({error: "Missing authorization header"});
      }

      const homeData = req.body;
      
      // Validate required fields
      const requiredFields = [
        "creditScore",
        "accounts",
        "collections",
        "totalDebt",
        "utilizationRate",
        "openAccounts",
        "negativeItems",
      ];
      
      for (const field of requiredFields) {
        if (!(field in homeData)) {
          return res.status(400).json({
            error: `Missing required field: ${field}`,
          });
        }
      }

      // Save to Firestore
      const userRef = admin.firestore().collection("users").doc(uid);
      
      // Update user document with import metadata
      await userRef.update({
        lastHomeDataImport: admin.firestore.FieldValue.serverTimestamp(),
        homeDataStatus: "imported",
      });

      // Save HomeData document
      await userRef.collection("homeData").doc("current").set(homeData, {merge: true});

      // Log the import
      console.log(`Imported HomeData for user: ${uid}`);
      console.log(`  Credit Score: ${homeData.creditScore}`);
      console.log(`  Total Debt: $${homeData.totalDebt}`);
      console.log(`  Accounts: ${homeData.accounts.length}`);
      console.log(`  Collections: ${homeData.collections.length}`);

      return res.status(200).json({
        success: true,
        message: "HomeData imported successfully",
        data: {
          uid,
          creditScore: homeData.creditScore,
          totalDebt: homeData.totalDebt,
          accounts: homeData.accounts.length,
          collections: homeData.collections.length,
        },
      });
    } catch (error) {
      console.error("Error importing HomeData:", error);
      return res.status(500).json({
        error: "Failed to import HomeData",
        details: error.message,
      });
    }
  }
);

/**
 * Export HomeData from Firestore to JSON
 * 
 * Deploy with:
 *   firebase deploy --only functions:exportHomeData
 * 
 * Use:
 *   curl -X GET "https://your-region-your-project.cloudfunctions.net/exportHomeData?uid=USER_UID" \
 *     -H "Authorization: Bearer $(gcloud auth application-default print-access-token)"
 */
exports.exportHomeData = functions.https.onRequest(
  {cors: true},
  async (req, res) => {
    try {
      const uid = req.query.uid;
      
      if (!uid) {
        return res.status(400).json({error: "Missing uid parameter"});
      }

      const doc = await admin
        .firestore()
        .collection("users")
        .doc(uid)
        .collection("homeData")
        .doc("current")
        .get();

      if (!doc.exists) {
        return res.status(404).json({error: "HomeData not found for user"});
      }

      return res.status(200).json(doc.data());
    } catch (error) {
      console.error("Error exporting HomeData:", error);
      return res.status(500).json({
        error: "Failed to export HomeData",
        details: error.message,
      });
    }
  }
);
