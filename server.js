const express = require("express");
const cors = require("cors");
const CryptoJS = require("crypto-js");
const axios = require("axios");

const app = express();

app.use(cors());
app.use(express.json());

const MERCHANT_CODE = "123123";
const SECRET_KEY = "0a4ff35fe65e4dffb9dcab5efed3ea57";

const AG_API = "https://pre-api-area.agsoftgames.com";

function makeSignature(data) {
  const signText = JSON.stringify(data);
  return CryptoJS.HmacSHA256(signText, SECRET_KEY).toString();
}

app.get("/", (req, res) => {
  res.send("AG API Server Running");
});

app.post("/launch", async (req, res) => {
  try {
    const body = {
      merchantCode: MERCHANT_CODE,
      playerId: req.body.playerId,
      gameId: req.body.gameId,
      timestamp: Date.now()
    };

    const signature = makeSignature(body);

    const response = await axios.post(
      `${AG_API}/game/launch`,
      body,
      {
        headers: {
          "Signature": signature
        }
      }
    );

    res.json(response.data);

  } catch (error) {
    res.status(500).json({
      error: "API Error",
      message: error.message
    });
  }
});

app.listen(3000, () => {
  console.log("Server running on port 3000");
});