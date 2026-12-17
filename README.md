# EasySwapnow and Chainflip joint technical review

This bundle contains EasySwapnow's current Chainflip Broker adapter and its former SwapKit adapter. The local server runs the Chainflip adapter. The SwapKit source is included for migration comparison.

## Run locally

1. Install Node.js 20 or newer and run `npm install`.
2. Copy `.env.example` to `.env` and enter a Chainflip Perseverance broker key.
3. Run `npm start`. The service listens on `127.0.0.1:3000` and stores exchanges in memory.

## Review a testnet swap

Use `GET /currencies` to see enabled assets and `GET /pairs` to see candidate pairs. A candidate pair still needs a successful live quote.

Send the following JSON to `POST /quote`.

```json
{"from":{"ticker":"BTC","network":"bitcoin"},"to":{"ticker":"ETH","network":"ethereum"},"amount":"0.001","slippagePercent":1}
```

The adapter calls `/quotes-native` and returns the estimated output, fee breakdown, minimum swap rate and duration.

Send the following JSON to `POST /exchange` after replacing both placeholder addresses with testnet addresses you control.

```json
{"tickerFrom":"BTC","networkFrom":"bitcoin","tickerTo":"ETH","networkTo":"ethereum","amount":"0.001","slippagePercent":1,"addressTo":"YOUR_TESTNET_ETH_ADDRESS","userRefundAddress":"YOUR_TESTNET_BTC_ADDRESS"}
```

This opens a Perseverance deposit channel and returns its address, source-chain expiry block and tracking identifiers. The server does not sign or broadcast deposits. Use `GET /exchange/<local-id>` to refresh status through the broker swap ID or deposit-channel lookup.

## Joint review questions

- Do the quote selection, minimum price and DCA parameters match broker recommendations?
- Are the source-network refund address and deposit expiry presented correctly?
- How should we handle deposits that are refunded in full or in part, especially for DCA swaps?
- Which broker ID, channel ID and transaction reference should users include in support requests?

## Offline verification

Run `npm test` after installing dependencies. The test exercises the HTTP server with mocked broker responses. Import `openapi.json` into your API client and use `example-requests.json` for sample bodies. See [review notes](REVIEW-NOTES.md) for the behavior and live review items.
