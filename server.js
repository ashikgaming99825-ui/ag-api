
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

const REQUEST_TIMEOUT_MS = 20000;

// Health check
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "AG API Server Running",
    configured: {
      domain: Boolean(AG_API_DOMAIN),
      merchantCode: Boolean(AG_MERCHANT_CODE),
      secretKey: Boolean(AG_SECRET_KEY),
      currencyCode: Boolean(AG_CURRENCY_CODE)
    }
  });
});

// AG API error handler
function getSafeError(error) {
  return {
    message: error.message || "Unknown error",
    code: error.code || null,
    agMessage: error.agMessage || null,
    httpStatus: error.httpStatus || null
  };
}

// Common signed AG API request
async function callAG(endpoint, body) {
  if (
    !AG_API_DOMAIN ||
    !AG_MERCHANT_CODE ||
    !AG_SECRET_KEY
  ) {
    const error = new Error(
      "AG environment variables are missing"
    );
    error.code = "CONFIG_ERROR";
    throw error;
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      }
    );
  } catch (error) {
    console.error("AG NETWORK ERROR:", {
      endpoint,
      name: error.name,
      message: error.message
    });

    const networkError = new Error(
      "AG network request failed"
    );
    networkError.code = "NETWORK_ERROR";
    throw networkError;
  }

  const responseText = await response.text();

  let result;

  try {
    result = JSON.parse(responseText);
  } catch {
    console.error("AG NON-JSON RESPONSE:", {
      endpoint,
      httpStatus: response.status,
      responsePreview: responseText.slice(0, 300)
    });

    const parseError = new Error(
      "AG returned a non-JSON response"
    );
    parseError.code = "INVALID_RESPONSE";
    parseError.httpStatus = response.status;
    throw parseError;
  }

  console.log("AG API RESULT:", {
    endpoint,
    httpStatus: response.status,
    code: result.code || null
  });

  if (
    !response.ok ||
    String(result.code) !== "C10000"
  ) {
    const error = new Error("AG API request failed");
    error.code = result.code || "AG_API_ERROR";
    error.httpStatus = response.status;
    error.agMessage =
      result.msg || result.message || null;

    console.error("AG API ERROR:", {
      endpoint,
      httpStatus: response.status,
      code: error.code,
      message: error.agMessage
    });

    throw error;
  }

  return result;
}

// Standard error response
function sendAGError(res, error, operation) {
  const safeError = getSafeError(error);

  console.error(`${operation} ERROR:`, safeError);

  return res.status(502).json({
    success: false,
    message:
      operation === "Launch"
        ? "Unable to launch game"
        : `Unable to ${operation.toLowerCase()}`,
    code: safeError.code
  });
}

// 1. Game categories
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
    return sendAGError(res, error, "Categories");
  }
});

// 2. Games by category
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
    return sendAGError(res, error, "Games");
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

    console.log("AG LAUNCH REQUEST:", {
      gameCode,
      currencyCode: AG_CURRENCY_CODE,
      terminalType: body.terminalType
    });

    const result = await callAG(
      "/game/v5/game/url",
      body
    );

    const gameUrl = result.data?.gameUrl;

    if (
      typeof gameUrl !== "string" ||
      !gameUrl.trim()
    ) {
      console.error("AG LAUNCH URL MISSING:", {
        code: result.code,
        dataKeys: result.data
          ? Object.keys(result.data)
          : []
      });

      return res.status(502).json({
        success: false,
        message: "AG did not return a game URL"
      });
    }

    let parsedUrl;

    try {
      parsedUrl = new URL(gameUrl);
    } catch {
      return res.status(502).json({
        success: false,
        message: "AG returned an invalid game URL"
      });
    }

    if (parsedUrl.protocol !== "https:") {
      return res.status(502).json({
        success: false,
        message: "AG returned an unsupported game URL"
      });
    }

    return res.status(200).json({
      success: true,
      gameUrl
    });
  } catch (error) {
    return sendAGError(res, error, "Launch");
  }
});

// Invalid JSON handler
app.use((error, req, res, next) => {
  if (
    error instanceof SyntaxError &&
    error.status === 400 &&
    "body" in error
  ) {
    return res.status(400).json({
      success: false,
      message: "Invalid JSON request"
    });
  }

  console.error("SERVER ERROR:", error.message);

  return res.status(500).json({
    success: false,
    message: "Internal server error"
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`AG API listening on port ${PORT}`);
});
