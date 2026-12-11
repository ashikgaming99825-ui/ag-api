
const express = require("express");
const crypto = require("crypto");
const cors = require("cors");

const app = express();

app.set("trust proxy", 1);
app.use(cors());
app.use(express.json({ limit: "100kb" }));

const PORT = process.env.PORT || 3000;

const AG_API_DOMAIN = (
  process.env.AG_API_DOMAIN || ""
).replace(/\/+$/, "");

const AG_MERCHANT_CODE = process.env.AG_MERCHANT_CODE;
const AG_SECRET_KEY = process.env.AG_SECRET_KEY;
const AG_CURRENCY_CODE = process.env.AG_CURRENCY_CODE;

// Server health check
app.get("/", (req, res) => {
  res.status(200).send("AG API Server Running");
});

// Common signed AG API request
async function callAG(endpoint, body) {
  if (
    !AG_API_DOMAIN ||
    !AG_MERCHANT_CODE ||
    !AG_SECRET_KEY
  ) {
    throw new Error(
      "AG environment variables are missing"
    );
  }

  const timestamp = String(Date.now());
  const nonce = crypto.randomBytes(16).toString("hex");
  const contentProcessingType = "HmacSHA256";
  const bodyText = JSON.stringify(body);

  const rawSignature =
    AG_MERCHANT_CODE +
    timestamp +
    nonce +
    contentProcessingType +
    bodyText;

  const sign = crypto
    .createHmac("sha256", AG_SECRET_KEY)
    .update(rawSignature, "utf8")
    .digest("hex");

  let response;

  try {
    response = await fetch(
      `${AG_API_DOMAIN}${endpoint}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-MERCHANT-CODE": AG_MERCHANT_CODE,
          "X-TIMESTAMP": timestamp,
          "X-NONCE": nonce,
          "X-SIGN": sign,
          "X-CONTENT-PROCESSING-TYPE":
            contentProcessingType
        },
        body: bodyText,
        signal: AbortSignal.timeout(20000)
      }
    );
  } catch (error) {
    console.error(
      "AG NETWORK ERROR:",
      error.name,
      error.message
    );

    throw new Error(
      `AG network request failed: ${error.message}`
    );
  }

  const responseText = await response.text();

  let result;

  try {
    result = JSON.parse(responseText);
  } catch {
    console.error(
      "AG NON-JSON RESPONSE:",
      response.status,
      responseText.slice(0, 1000)
    );

    throw new Error(
      `AG returned non-JSON response, HTTP ${response.status}`
    );
  }

  console.log("AG RESPONSE STATUS:", response.status);
  console.log(
    "AG RESPONSE CODE:",
    result.code || "No code"
  );

  // AG API uses code C10000 for success.
  // Do not check result.success === true.
  if (
    !response.ok ||
    String(result.code) !== "C10000"
  ) {
    console.error(
      "AG RESPONSE BODY:",
      JSON.stringify(result).slice(0, 2000)
    );

    const error = new Error("AG API request failed");
    error.code = result.code || null;
    error.agMessage =
      result.msg || result.message || null;

    throw error;
  }

  return result;
}

// 1. Get game categories
app.get("/api/categories", async (req, res) => {
  try {
    const body = {
      reqTraceId: crypto.randomUUID(),
      lang: "en"
    };

    if (AG_CURRENCY_CODE) {
      body.currencyCode = AG_CURRENCY_CODE;
    }

    const result = await callAG(
      "/game/v5/categories",
      body
    );

    return res.status(200).json({
      success: true,
      data: result.data
    });
  } catch (error) {
    console.error(
      "Categories error:",
      error.code || "",
      error.agMessage || "",
      error.message
    );

    return res.status(502).json({
      success: false,
      message: "Unable to load game categories",
      code: error.code || null
    });
  }
});

// 2. Get games by category
app.get("/api/games", async (req, res) => {
  try {
    const categoryCode = String(
      req.query.categoryCode || ""
    ).trim();

    const pageIndex = Number(
      req.query.pageIndex || 1
    );

    if (
      !categoryCode ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(categoryCode) ||
      !Number.isInteger(pageIndex) ||
      pageIndex < 1
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Valid categoryCode and pageIndex required"
      });
    }

    const body = {
      reqTraceId: crypto.randomUUID(),
      categoryCode,
      lang: "en",
      pageIndex
    };

    if (AG_CURRENCY_CODE) {
      body.currencyCode = AG_CURRENCY_CODE;
    }

    const result = await callAG(
      "/game/v5/games",
      body
    );

    return res.status(200).json({
      success: true,
      data: result.data
    });
  } catch (error) {
    console.error(
      "Games error:",
      error.code || "",
      error.agMessage || "",
      error.message
    );

    return res.status(502).json({
      success: false,
      message: "Unable to load games",
      code: error.code || null
    });
  }
});

// 3. Launch a game
app.post("/api/launch", async (req, res) => {
  try {
    if (!AG_CURRENCY_CODE) {
      return res.status(500).json({
        success: false,
        message: "AG_CURRENCY_CODE is missing"
      });
    }

    const playerId = String(
      req.body?.playerId || ""
    ).trim();

    const gameCode = String(
      req.body?.gameCode || ""
    ).trim();

    if (!playerId || playerId.length > 128) {
      return res.status(400).json({
        success: false,
        message: "Valid playerId is required"
      });
    }

    if (
      !gameCode ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(gameCode)
    ) {
      return res.status(400).json({
        success: false,
        message: "Valid gameCode is required"
      });
    }

    const body = {
      reqTraceId: crypto.randomUUID(),
      gameCode,
      playerId,
      currencyCode: AG_CURRENCY_CODE,
      language: "en",
      terminalType: "PHONE",
      ipAddress: req.ip
    };

    const result = await callAG(
      "/game/v5/game/url",
      body
    );

    const gameUrl = result.data?.gameUrl;

    if (!gameUrl) {
      console.error(
        "AG launch response missing gameUrl:",
        JSON.stringify(result).slice(0, 1000)
      );

      return res.status(502).json({
        success: false,
        message: "AG did not return a game URL"
      });
    }

    return res.status(200).json({
      success: true,
      gameUrl
    });
  } catch (error) {
    console.error(
      "Launch error:",
      error.code || "",
      error.agMessage || "",
      error.message
    );

    return res.status(502).json({
      success: false,
      message: "Unable to launch game",
      code: error.code || null
    });
  }
});

// Handle invalid JSON
app.use((error, req, res, next) => {
  if (
    error instanceof SyntaxError &&
    error.status === 400
  ) {
    return res.status(400).json({
      success: false,
      message: "Invalid JSON request"
    });
  }

  console.error("Server error:", error.message);

  return res.status(500).json({
    success: false,
    message: "Internal server error"
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`AG API listening on port ${PORT}`);
});
