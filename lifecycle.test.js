const assert = require("node:assert/strict");
const { test } = require("node:test");
const axios = require("axios");
const examples = require("./example-requests.json");

test("quote, deposit channel and refund through the review HTTP API", async () => {
  process.env.CHAINFLIP_API_KEY = "offline-fixture";
  process.env.CHAINFLIP_API_BASE_URL = "https://perseverance.chainflip-broker.io";
  const asset = { enabled: true, direction: "both", platforms: ["chainflip"] };
  const calls = [];
  const originalAdapter = axios.defaults.adapter;
  axios.defaults.adapter = async (config) => {
    const endpoint = new URL(config.url).pathname;
    calls.push(endpoint);
    let data;
    if (endpoint === "/assets") {
      assert.equal(config.headers.get("X-API-Key"), undefined);
      data = { assets: [
        { ...asset, id: "btc.btc", ticker: "BTC", decimals: 8, minimalAmountNative: "40000" },
        { ...asset, id: "eth.eth", ticker: "ETH", decimals: 18, minimalAmountNative: "10000000000000000" },
      ] };
    } else {
      assert.equal(config.headers.get("X-API-Key"), "offline-fixture");
      if (endpoint === "/quotes-native") {
        assert.equal(config.params.amount, "100000");
        data = [{
          type: "dca", platform: "chainflip", ingressAsset: "btc.btc", egressAsset: "eth.eth",
          egressAmountNative: "20000000000000000", estimatedPrice: 20,
          numberOfChunks: 4, chunkIntervalBlocks: 2, estimatedDurationSeconds: 120,
          includedFees: [{ type: "network", asset: "eth.eth", amount: 0.0001 }],
        }];
      } else if (endpoint === "/swap") {
        assert.equal(config.params.minimumPrice, 19.8);
        assert.equal(config.params.numberOfChunks, 4);
        assert.equal(config.params.refundAddress, examples.exchange.userRefundAddress);
        data = {
          id: null, channelId: 23, issuedBlock: 123, network: "Bitcoin",
          address: "fixture-deposit", sourceExpiryBlock: 456,
          destinationAddress: examples.exchange.addressTo,
        };
      } else {
        assert.equal(endpoint, "/status-by-deposit-channel");
        assert.deepEqual(config.params, { channelId: 23, issuedBlock: 123, network: "Bitcoin" });
        data = { id: 42, status: {
          state: "completed", deposit: { transactionReference: "fixture-deposit-transaction" },
          refundEgress: {},
        } };
      }
    }
    return { data, status: 200, statusText: "OK", headers: {}, config };
  };
  const server = require("./server").listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
    const base = "http://127.0.0.1:" + server.address().port;
    const post = (endpoint, body) => fetch(base + endpoint, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await post("/quote", { ...examples.quote, amount: "0.0001" })).status, 400);
    const quote = await (await post("/quote", examples.quote)).json();
    assert.equal(quote.amountTo, "0.02");
    assert.equal(quote.chainflipDetails.estimatedSeconds, 120);
    assert.equal(quote.chainflipDetails.fees[0].type, "network");
    const create = await post("/exchange", examples.exchange);
    assert.equal(create.status, 201);
    const exchange = await create.json();
    assert.equal(exchange.addressFrom, "fixture-deposit");
    assert.equal(exchange.chainflip.sourceExpiryBlock, 456);
    const tracked = await (await fetch(base + "/exchange/" + exchange.id)).json();
    assert.equal(tracked.status, "refunded");
    assert.equal(tracked.chainflip.brokerId, 42);
    assert.equal(tracked.chainflip.depositHash, "fixture-deposit-transaction");
    assert.deepEqual(calls, ["/assets", "/quotes-native", "/quotes-native", "/swap", "/status-by-deposit-channel"]);
  } finally {
    axios.defaults.adapter = originalAdapter;
    await new Promise((resolve) => server.close(resolve));
  }
});
