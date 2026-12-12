
const express = require("express");
const crypto = require("crypto");
const cors = require("cors");
const admin = require("firebase-admin");

const app = express();

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;

let db = null;
let firebaseReady = false;

// Firebase Admin: service account JSON comes from Render Environment.
try {
  const serviceAccountText =
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (serviceAccountText) {
    const serviceAccount = JSON.parse(serviceAccountText);

    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
    }

    db = admin.firestore();
    firebaseReady = true;
    console.log("Firebase Admin initialized");
  } else {
    console.warn("FIREBASE_SERVICE_ACCOUNT_JSON is not configured");
  }
} catch (error) {
  console.error("Firebase initialization failed:", error.message);
}

const AG_API_DOMAIN = (process.env.AG_API_DOMAIN || "").replace(/\/+$/, "");
const AG_MERCHANT_CODE = process.env.AG_MERCHANT_CODE || "";
const AG_SECRET_KEY = process.env.AG_SECRET_KEY || "";
const AG_CURRENCY_CODE = process.env.AG_CURRENCY_CODE || "BDT";

function agConfigured() {
  return Boolean(
    AG_API_DOMAIN &&
    AG_MERCHANT_CODE &&
    AG_SECRET_KEY
  );
}

async function callAG(endpoint, body) {
  if (!agConfigured()) {
    throw new Error("AG API environment variables are missing");
  }

  const timestamp = Date.now().toString();
  const nonce = crypto.randomBytes(16).toString("hex");
  const contentType = "HmacSHA256";
  const bodyText = JSON.stringify(body);

  const signText =
    AG_MERCHANT_CODE +
    timestamp +
    nonce +
    contentType +
    bodyText;

  const sign = crypto
    .createHmac("sha256", AG_SECRET_KEY)
    .update(signText)
    .digest("hex");

  const response = await fetch(
    `${AG_API_DOMAIN}${endpoint}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MERCHANT-CODE": AG_MERCHANT_CODE,
        "X-TIMESTAMP": timestamp,
        "X-NONCE": nonce,
        "X-SIGN": sign,
        "X-CONTENT-PROCESSING-TYPE": contentType,
      },
      body: bodyText,
      signal: AbortSignal.timeout(25000),
    }
  );

  const text = await response.text();
  let result;

  try {
    result = JSON.parse(text);
  } catch {
    throw new Error(
      `AG API returned non-JSON response (HTTP ${response.status})`
    );
  }

  if (!response.ok) {
    throw new Error(`AG API HTTP ${response.status}`);
  }

  if (String(result.code) !== "C10000") {
    const message =
      result.message || result.msg || "AG API request failed";
    throw new Error(`${result.code || "AG_ERROR"}: ${message}`);
  }

  return result;
}

// Verify Firebase ID token and active admin permission.
async function requireAdmin(req, res, next) {
  try {
    if (!firebaseReady || !db) {
      return res.status(503).json({
        success: false,
        message: "Firebase Admin is not configured",
      });
    }

    const authHeader = req.headers.authorization || "";
    const match = authHeader.match(/^Bearer (.+)$/i);

    if (!match) {
      return res.status(401).json({
        success: false,
        message: "Firebase login required",
      });
    }

    const decoded = await admin.auth().verifyIdToken(match[1]);
    const adminDoc = await db.collection("admins").doc(decoded.uid).get();

    if (!adminDoc.exists || adminDoc.data().active !== true) {
      return res.status(403).json({
        success: false,
        message: "Admin permission denied",
      });
    }

    req.adminUid = decoded.uid;
    next();
  } catch (error) {
    console.error("Admin authentication failed:", error.message);
    return res.status(401).json({
      success: false,
      message: "Invalid or expired login. Sign in again.",
    });
  }
}

// Health check
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "AG API Server Running",
    configured: {
      domain: Boolean(AG_API_DOMAIN),
      merchantCode: Boolean(AG_MERCHANT_CODE),
      secretKey: Boolean(AG_SECRET_KEY),
      currencyCode: Boolean(AG_CURRENCY_CODE),
      firebaseAdmin: firebaseReady,
    },
  });
});

// Categories
app.get("/api/categories", async (req, res) => {
  try {
    const body = {
      reqTraceId: crypto.randomUUID(),
      lang: String(req.query.lang || "en"),
    };

    if (AG_CURRENCY_CODE) {
      body.currencyCode = AG_CURRENCY_CODE;
    }

    const result = await callAG("/game/v5/categories", body);
    res.json(result);
  } catch (error) {
    console.error("Categories error:", error.message);
    res.status(502).json({
      success: false,
      message: error.message,
    });
  }
});

// Games list
app.get("/api/games", async (req, res) => {
  try {
    const body = {
      categoryCode: String(req.query.categoryCode || ""),
      pageIndex: Number(req.query.pageIndex || 1),
      lang: String(req.query.lang || "en"),
    };

    if (!body.categoryCode) {
      return res.status(400).json({
        success: false,
        message: "categoryCode is required",
      });
    }

    const result = await callAG("/game/v5/games", body);
    res.json(result);
  } catch (error) {
    console.error("Games error:", error.message);
    res.status(502).json({
      success: false,
      message: error.message,
    });
  }
});

// Launch a game
app.post("/api/launch", async (req, res) => {
  try {
    const gameCode = String(req.body.gameCode || "").trim();
    const playerId = String(req.body.playerId || "").trim();

    if (!gameCode || !playerId) {
      return res.status(400).json({
        success: false,
        message: "gameCode and playerId are required",
      });
    }

    const body = {
      gameCode,
      playerId,
      currencyCode: String(
        req.body.currencyCode || AG_CURRENCY_CODE
      ),
      language: String(req.body.language || "en"),
      terminalType: "PHONE",
      ipAddress: String(
        req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
        req.socket.remoteAddress ||
        ""
      ),
    };

    if (req.body.phone) {
      body.phone = String(req.body.phone);
    }

    const result = await callAG("/game/v5/game/url", body);
    res.json(result);
  } catch (error) {
    console.error("Launch error:", error.message);
    res.status(502).json({
      success: false,
      message: error.message,
    });
  }
});

// Admin: list pending deposit requests
app.get(
  "/api/admin/deposit-requests",
  requireAdmin,
  async (req, res) => {
    try {
      const snapshot = await db
        .collection("depositRequests")
        .where("status", "==", "pending")
        .limit(100)
        .get();

      const requests = snapshot.docs.map((doc) => ({
        id: doc.id,
        ...doc.data(),
      }));

      res.json({ success: true, requests });
    } catch (error) {
      console.error("Deposit list error:", error.message);
      res.status(500).json({
        success: false,
        message: "Could not load deposit requests",
      });
    }
  }
);

// Admin: approve a virtual-points request exactly once
app.post(
  "/api/admin/deposit-requests/:id/approve",
  requireAdmin,
  async (req, res) => {
    try {
      const requestId = req.params.id;
      const referenceCode = String(
        req.body.referenceCode || ""
      ).trim();

      if (referenceCode.length < 4 || referenceCode.length > 100) {
        return res.status(400).json({
          success: false,
          message: "A valid reference code is required",
        });
      }

      const requestRef = db.collection("depositRequests").doc(requestId);
      const referenceHash = crypto
        .createHash("sha256")
        .update(referenceCode.toLowerCase())
        .digest("hex");
      const lockRef = db.collection("depositReferenceLocks").doc(referenceHash);

      await db.runTransaction(async (transaction) => {
        const requestDoc = await transaction.get(requestRef);

        if (!requestDoc.exists) {
          throw new Error("REQUEST_NOT_FOUND");
        }

        const request = requestDoc.data();

        if (request.status !== "pending") {
          throw new Error("REQUEST_NOT_PENDING");
        }

        if (request.type !== "virtual_points") {
          throw new Error("INVALID_REQUEST_TYPE");
        }

        if (
          typeof request.uid !== "string" ||
          !request.uid ||
          !Number.isSafeInteger(request.amount) ||
          request.amount < 100 ||
          request.amount > 30000
        ) {
          throw new Error("INVALID_REQUEST_DATA");
        }

        if (request.referenceCode !== referenceCode) {
          throw new Error("REFERENCE_MISMATCH");
        }

        const lockDoc = await transaction.get(lockRef);

        if (lockDoc.exists) {
          throw new Error("REFERENCE_ALREADY_USED");
        }

        const userRef = db.collection("users").doc(request.uid);
        const userDoc = await transaction.get(userRef);

        if (!userDoc.exists) {
          throw new Error("USER_NOT_FOUND");
        }

        const currentPoints = Number(userDoc.data().points || 0);

        if (
          !Number.isSafeInteger(currentPoints) ||
          currentPoints < 0 ||
          currentPoints + request.amount > Number.MAX_SAFE_INTEGER
        ) {
          throw new Error("INVALID_USER_POINTS");
        }

        transaction.update(userRef, {
          points: currentPoints + request.amount,
        });

        transaction.create(lockRef, {
          requestId,
          usedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        transaction.update(requestRef, {
          status: "approved",
          creditedPoints: request.amount,
          approvedAt: admin.firestore.FieldValue.serverTimestamp(),
          approvedBy: req.adminUid,
        });
      });

      res.json({
        success: true,
        message: "Virtual points credited successfully",
      });
    } catch (error) {
      const knownErrors = {
        REQUEST_NOT_FOUND: [404, "Request not found"],
        REQUEST_NOT_PENDING: [409, "Request has already been processed"],
        INVALID_REQUEST_TYPE: [400, "Invalid request type"],
        INVALID_REQUEST_DATA: [400, "Invalid request data"],
        REFERENCE_MISMATCH: [400, "Reference code does not match"],
        REFERENCE_ALREADY_USED: [409, "Reference code already used"],
        USER_NOT_FOUND: [404, "User account not found"],
        INVALID_USER_POINTS: [400, "User points value is invalid"],
      };

      const known = knownErrors[error.message];

      if (known) {
        return res.status(known[0]).json({
          success: false,
          message: known[1],
        });
      }

      console.error("Approve error:", error.message);
      res.status(500).json({
        success: false,
        message: "Could not approve request",
      });
    }
  }
);

// Admin: reject a pending request
app.post(
  "/api/admin/deposit-requests/:id/reject",
  requireAdmin,
  async (req, res) => {
    try {
      const requestRef = db
        .collection("depositRequests")
        .doc(req.params.id);

      await db.runTransaction(async (transaction) => {
        const requestDoc = await transaction.get(requestRef);

        if (!requestDoc.exists) {
          throw new Error("REQUEST_NOT_FOUND");
        }

        if (requestDoc.data().status !== "pending") {
          throw new Error("REQUEST_NOT_PENDING");
        }

        transaction.update(requestRef, {
          status: "rejected",
          rejectedAt: admin.firestore.FieldValue.serverTimestamp(),
          rejectedBy: req.adminUid,
        });
      });

      res.json({
        success: true,
        message: "Request rejected",
      });
    } catch (error) {
      if (error.message === "REQUEST_NOT_FOUND") {
        return res.status(404).json({
          success: false,
          message: "Request not found",
        });
      }

      if (error.message === "REQUEST_NOT_PENDING") {
        return res.status(409).json({
          success: false,
          message: "Request has already been processed",
        });
      }

      console.error("Reject error:", error.message);
      res.status(500).json({
        success: false,
        message: "Could not reject request",
      });
    }
  }
);

app.listen(PORT, () => {
  console.log(`AG API server listening on port ${PORT}`);
});
