// TEMP diagnostic — returns ONLY booleans/flags, never any key value.
// Delete right after diagnosing the Bold test/production mode issue.
const bold = require("../lib/bold.js");

module.exports = async function handler(req, res) {
  const prod = process.env.BOLD_API_KEY_PROD || "";
  const test = process.env.BOLD_API_KEY_TEST || "";
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({
    boldEnvIsProduction: process.env.BOLD_ENV === "production", // safe boolean, no raw value
    boldEnvLooksWrong: Boolean(process.env.BOLD_ENV) && process.env.BOLD_ENV !== "production" && process.env.BOLD_ENV !== "test",
    resolvedEnv: bold.env(),                        // what the code actually uses
    prodKeySet: Boolean(prod),
    testKeySet: Boolean(test),
    prodEqualsTest: Boolean(prod) && prod === test, // true = someone pasted the test key as prod
    kvUrlSet: Boolean(process.env.KV_REST_API_URL),
    kvTokenSet: Boolean(process.env.KV_REST_API_TOKEN),
  });
};
