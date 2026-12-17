const axios = require("axios");
const { randomUUID } = require("node:crypto");

const networks = {
  btc: "bitcoin", eth: "ethereum", arb: "arbitrum-network", sol: "solana",
  tron: "tron", bsc: "binance-smart-chain", hub: "assethub",
};
const aliases = { ...networks, arbitrum: networks.arb, trx: networks.tron, polkadot: networks.hub };
const terminalStatuses = new Set(["finished", "failed", "refunded", "partial"]);
let catalogCache;
let catalogRequest;

function error(status, message) {
  return Object.assign(new Error(message), { status });
}

function baseUrl() {
  return (process.env.CHAINFLIP_API_BASE_URL || "https://chainflip-broker.io").replace(/\/$/, "");
}

function isTestnet() {
  return new URL(baseUrl()).hostname === "perseverance.chainflip-broker.io";
}

async function request(path, params, authenticated = true) {
  const key = process.env.CHAINFLIP_API_KEY?.trim();
  if (authenticated && !key) throw error(503, "Chainflip broker credentials are not configured.");
  try {
    const { data } = await axios.get(baseUrl() + path, {
      params, timeout: 15000, maxRedirects: 0,
      headers: authenticated ? { "X-API-Key": key } : {},
    });
    return data;
  } catch (cause) {
    const status = cause.response?.status;
    const detail = cause.response?.data?.detail;
    if (status === 401) throw error(503, "Chainflip broker credentials were rejected.");
    if ([400, 403, 404, 422, 429, 503].includes(status)) {
      throw error(status, typeof detail === "string" ? detail : "Chainflip could not complete this request.");
    }
    throw error(502, "Chainflip broker is temporarily unavailable.");
  }
}

async function loadCatalog() {
  const response = await request("/assets", undefined, false);
  const currencies = (response?.assets || []).flatMap((asset) => {
    if (!asset.enabled || !asset.platforms?.includes("chainflip") || !asset.id || !asset.ticker ||
        !Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 30) return [];
    const network = networks[asset.id.split(".").at(-1)] || String(asset.network || "").toLowerCase();
    if (!network) return [];
    return [{
      ticker: asset.ticker, network, name: asset.name || asset.ticker,
      image: typeof asset.assetLogo === "string" && asset.assetLogo.startsWith("/assets/")
        ? baseUrl() + asset.assetLogo : "",
      provider: "chainflip", enabled: true, isFiat: false, hasExtra: false,
      isAvailableFixed: false, isAvailableFloat: true, decimals: asset.decimals,
      chainflip: { id: asset.id, testnet: isTestnet(), direction: asset.direction, minimum: asset.minimalAmountNative,
        usdPrice: Number(asset.usdPrice) > 0 ? Number(asset.usdPrice) : null },
    }];
  });
  if (!currencies.length) throw error(502, "Chainflip returned no enabled assets.");
  catalogCache = { currencies, expiresAt: Date.now() + 300000 };
  return currencies;
}

async function getCurrencies() {
  if (catalogCache?.expiresAt > Date.now()) return catalogCache.currencies;
  catalogRequest ??= loadCatalog().finally(() => { catalogRequest = null; });
  return catalogRequest;
}

const currencyKey = (asset) => asset.ticker.toLowerCase() + ":" + asset.network;
const canSend = (asset) => ["both", "send"].includes(asset.chainflip.direction);
const canReceive = (asset) => ["both", "receive"].includes(asset.chainflip.direction);

async function getPairMap() {
  const assets = await getCurrencies();
  const destinations = assets.filter(canReceive).map(currencyKey);
  return Object.fromEntries(assets.filter(canSend).map((asset) => {
    const key = currencyKey(asset);
    return [key, destinations.filter((destination) => destination !== key)];
  }));
}

function findCurrency(assets, input) {
  const ticker = String(input?.ticker || "").trim().toLowerCase();
  const network = String(input?.network || "").trim().toLowerCase();
  return assets.find((asset) => currencyKey(asset) === ticker + ":" + (aliases[network] || network));
}

function nativeAmount(amount, decimals) {
  const raw = String(amount ?? "").trim();
  if (!/^\d{1,30}(?:\.\d{1,30})?$/.test(raw) || Number(raw) <= 0) {
    throw error(400, "Enter a positive send amount.");
  }
  const [whole, remainder = ""] = raw.split(".");
  const fraction = remainder.replace(/0+$/, "");
  if (fraction.length > decimals) throw error(400, "This asset does not support that many decimal places.");
  return BigInt(whole + fraction.padEnd(decimals, "0")).toString();
}

function formatNative(value, decimals) {
  const digits = String(value ?? "");
  if (!/^\d+$/.test(digits)) return null;
  if (!decimals) return digits;
  const padded = digits.padStart(decimals + 1, "0");
  const fractional = padded.slice(-decimals).replace(/0+$/, "");
  return padded.slice(0, -decimals) + (fractional ? "." + fractional : "");
}

async function getRange({ from } = {}) {
  const source = from ? findCurrency(await getCurrencies(), from) : null;
  return { min: source ? formatNative(source.chainflip.minimum, source.decimals) : null, max: null, unlimitedMax: false };
}

async function quote(payload) {
  if (payload.reverse) throw error(400, "Enter the amount you want to send to get a Chainflip quote.");
  const assets = await getCurrencies();
  const from = findCurrency(assets, payload.from);
  const to = findCurrency(assets, payload.to);
  if (!from || !to || !canSend(from) || !canReceive(to) || from.chainflip.id === to.chainflip.id) {
    throw error(400, "Choose a supported Chainflip send and receive pair.");
  }
  const amount = nativeAmount(payload.amount, from.decimals);
  const min = formatNative(from.chainflip.minimum, from.decimals);
  if (min && BigInt(amount) < BigInt(from.chainflip.minimum)) {
    throw error(400, `Chainflip requires at least ${min} ${from.ticker} for this asset.`);
  }
  const slippage = Number(payload.slippagePercent ?? 1);
  if (!Number.isFinite(slippage) || slippage < 0 || slippage >= 100) {
    throw error(400, "Enter a slippage tolerance from 0% to less than 100%.");
  }
  const response = await request("/quotes-native", {
    sourceAsset: from.chainflip.id, destinationAsset: to.chainflip.id, amount,
  });
  const routes = Array.isArray(response) ? response : [];
  const route = routes.filter((item) =>
    (!item.platform || item.platform === "chainflip") && ["regular", "dca"].includes(item.type) &&
    item.ingressAsset === from.chainflip.id && item.egressAsset === to.chainflip.id &&
    Number(item.estimatedPrice) > 0 && Number.isFinite(Number(item.estimatedPrice)) &&
    Number(formatNative(item.egressAmountNative, to.decimals)) > 0 &&
    (item.type !== "dca" || (Number.isInteger(item.numberOfChunks) && item.numberOfChunks > 1 &&
      Number.isInteger(item.chunkIntervalBlocks) && item.chunkIntervalBlocks > 0)))
    .sort((a, b) => Number(b.egressAmountNative) - Number(a.egressAmountNative))[0];
  if (!route) throw error(400, "Chainflip has no quote for this pair and amount.");

  const amountFrom = formatNative(amount, from.decimals);
  const amountTo = formatNative(route.egressAmountNative, to.decimals);
  const minimumPrice = Number(route.estimatedPrice) * (1 - slippage / 100);
  const details = {
    providers: ["Chainflip"], slippagePercent: slippage,
    minimumRate: `${minimumPrice.toPrecision(8)} ${to.ticker} per ${from.ticker}`,
    estimatedSeconds: route.estimatedDurationSeconds,
    fees: (route.includedFees || []).map((fee) => {
      const asset = assets.find((entry) => entry.chainflip.id === fee.asset);
      return { type: fee.type, amount: String(fee.amount), asset: asset?.ticker || fee.asset,
        usdValue: asset?.chainflip.usdPrice ? Number(fee.amount) * asset.chainflip.usdPrice : null };
    }),
  };
  return { from, to, route, minimumPrice, estimate: {
    provider: "chainflip", estimatedAmount: amountTo, amountFrom, amountTo, min, max: null,
    unlimitedMax: false, unavailable: false, chainflipDetails: details,
    fromUsd: from.chainflip.usdPrice ? Number(amountFrom) * from.chainflip.usdPrice : null,
    toUsd: to.chainflip.usdPrice ? Number(amountTo) * to.chainflip.usdPrice : null,
  } };
}

async function createExchange(payload) {
  const addressTo = String(payload.addressTo || "").trim();
  const refundAddress = String(payload.userRefundAddress || payload.refundAddress || "").trim();
  if (!addressTo || !refundAddress) throw error(400, "Enter the recipient and source-network refund addresses.");
  const { from, to, route, minimumPrice, estimate } = await quote({
    ...payload, from: { ticker: payload.tickerFrom, network: payload.networkFrom },
    to: { ticker: payload.tickerTo, network: payload.networkTo },
  });
  const channel = await request("/swap", {
    platform: "chainflip", sourceAsset: from.chainflip.id, destinationAsset: to.chainflip.id,
    destinationAddress: addressTo, refundAddress, minimumPrice,
    retryDurationInBlocks: route.recommendedRetryDurationInBlocks,
    livePriceSlippageTolerancePercent: route.recommendedLivePriceSlippageTolerancePercent,
    ...(route.type === "dca" ? { numberOfChunks: route.numberOfChunks, chunkIntervalBlocks: route.chunkIntervalBlocks } : {}),
  });
  if (typeof channel?.address !== "string" || !channel.address.trim() ||
      channel.destinationAddress !== addressTo ||
      (channel.id == null && !(channel.issuedBlock && channel.network && channel.channelId != null))) {
    throw error(502, "Chainflip did not return a usable deposit channel.");
  }
  const explorerUrl = /^https:\/\/scan\.chainflip\.io\/channels\/[\w-]+$/.test(channel.explorerUrl || "")
    ? channel.explorerUrl : null;
  return {
    id: `chainflip_${randomUUID()}`, provider: "chainflip", status: "waiting",
    tickerFrom: from.ticker, networkFrom: from.network, tickerTo: to.ticker, networkTo: to.network,
    amountFrom: estimate.amountFrom, amountTo: estimate.amountTo, addressFrom: channel.address, addressTo,
    createdAt: new Date().toISOString(),
    chainflip: { testnet: isTestnet(), brokerId: channel.id, channelId: channel.channelId, network: channel.network,
      issuedBlock: channel.issuedBlock, sourceExpiryBlock: channel.sourceExpiryBlock, explorerUrl,
      refundAddress, details: estimate.chainflipDetails },
  };
}

async function refreshExchangeStatus(exchange) {
  const swap = exchange.chainflip;
  if (Boolean(swap.testnet) !== isTestnet()) return exchange;
  if (terminalStatuses.has(exchange.status) || Date.now() - (swap.checkedAt || 0) < 5000) return exchange;
  const pending = { ...swap, checkedAt: Date.now() };
  try {
    const data = swap.brokerId != null
      ? await request("/status-by-id", { swapId: swap.brokerId })
      : await request("/status-by-deposit-channel", { issuedBlock: swap.issuedBlock, network: swap.network, channelId: swap.channelId });
    const remote = data?.status;
    const mapped = { waiting: "waiting", receiving: "confirming", swapping: "exchanging", sending: "sending", sent: "sending", completed: "finished", failed: "failed" };
    const status = remote?.state === "completed" && remote.refundEgress
      ? (remote.swapEgress ? "partial" : "refunded") : mapped[remote?.state] || exchange.status;
    return { ...exchange, status,
      completedAt: status === "finished" ? new Date().toISOString() : exchange.completedAt,
      chainflip: { ...pending, brokerId: swap.brokerId ?? data?.id, remoteStatus: remote?.state,
        depositHash: remote?.deposit?.transactionReference || swap.depositHash, statusError: null },
    };
  } catch (cause) {
    return { ...exchange, chainflip: { ...pending, statusError: cause.status === 404 ? null : cause.message } };
  }
}

module.exports = { getCurrencies, getPairMap, getRange, quote, createExchange, refreshExchangeStatus };
