#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const DEFAULT_CONFIG_NAME = "config.json";
const DEFAULT_LOG_FILE = "mycoffee-agent.log";
const DEFAULT_POLL_INTERVAL_MS = 2500;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30000;
const DEFAULT_TIMEOUT_MS = 5000;
const BACKOFF_STEPS_MS = [2000, 5000, 10000];
const PRINTER_TYPES = new Set(["lan", "usb", "bluetooth"]);

function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        options[key] = true;
      } else {
        options[key] = next;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      const key = arg.slice(1);
      const next = argv[i + 1];
      if (key === "c" && next && !next.startsWith("-")) {
        options.config = next;
        i += 1;
      } else if (key === "h") {
        options.help = true;
      } else {
        options[key] = true;
      }
      continue;
    }
    positional.push(arg);
  }
  const command = positional.shift() || "";
  return { command, positional, options };
}

function printUsage() {
  const lines = [
    "mycoffee-agent <command> [options]",
    "",
    "Commands:",
    "  doctor               Validate config, API, and printer connectivity",
    "  list-usb             List USB printers detected on this machine",
    "  test --station <id>  Print a test ticket for a station",
    "  pair --code <code>   Pair using a one-time code",
    "  run                  Poll and print jobs continuously",
    "",
    "Options:",
    "  --config <path>      Path to config.json (default: ./config.json)",
    "  --api <url>          Override API base URL (pair/run/doctor)",
    "  --station <code>     Station code (kitchen|bar|counter)",
    "  --code <code>        Pairing code",
    "  --name <name>        Agent name (optional)",
    "  --help               Show this help",
  ];
  console.log(lines.join("\n"));
}

function normalizeApiBase(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return raw.replace(/\/$/, "");
}

function readJsonFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

function parsePrinterMapping(value) {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (raw.startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (fs.existsSync(raw)) {
    try {
      return readJsonFile(raw);
    } catch {
      return null;
    }
  }
  return null;
}

function extractPrinters(config) {
  if (!config || typeof config !== "object") return null;
  if (config.printers && typeof config.printers === "object") return config.printers;
  if (config.printerMapping && typeof config.printerMapping === "object") return config.printerMapping;
  if (config.PRINTER_MAPPING && typeof config.PRINTER_MAPPING === "object") return config.PRINTER_MAPPING;
  return null;
}

function resolveConfigPath(options) {
  const override = options?.config || process.env.MYCOFFEE_AGENT_CONFIG;
  const target = override || path.resolve(process.cwd(), DEFAULT_CONFIG_NAME);
  return path.resolve(target);
}

function pickApiBase(options, fallback) {
  return normalizeApiBase(
    options?.api ||
      options?.apiBase ||
      options?.["api-base"] ||
      fallback ||
      ""
  );
}

function loadConfig({ configPath, allowMissing = false } = {}) {
  let fileConfig = null;
  if (configPath && fs.existsSync(configPath)) {
    try {
      fileConfig = readJsonFile(configPath);
    } catch (err) {
      const error = new Error("config_json_invalid");
      error.cause = err;
      throw error;
    }
  } else if (!allowMissing && configPath) {
    const error = new Error("config_file_missing");
    error.meta = { path: configPath };
    throw error;
  }

  const envPrinters = parsePrinterMapping(process.env.PRINTER_MAPPING || "");
  const filePrinters = extractPrinters(fileConfig);

  return {
    configPath,
    apiBase: normalizeApiBase(fileConfig?.apiBase || fileConfig?.api_base || process.env.API_BASE || ""),
    token: String(fileConfig?.token || process.env.AGENT_TOKEN || "").trim(),
    printers: filePrinters || envPrinters || {},
    pollIntervalMs: Number(fileConfig?.pollIntervalMs || process.env.POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS),
    heartbeatIntervalMs: Number(
      fileConfig?.heartbeatIntervalMs || process.env.HEARTBEAT_INTERVAL_MS || DEFAULT_HEARTBEAT_INTERVAL_MS
    ),
    requestTimeoutMs: Number(fileConfig?.requestTimeoutMs || process.env.REQUEST_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
    logFile: String(fileConfig?.logFile || process.env.LOG_FILE || DEFAULT_LOG_FILE),
    logMaxBytes: Number(fileConfig?.logMaxBytes || process.env.LOG_MAX_BYTES || 1_000_000),
  };
}

function saveConfig(configPath, nextConfig) {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(nextConfig, null, 2));
}

function sanitizeValue(value) {
  if (value == null) return value;
  if (typeof value === "string") {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
      .replace(/api[_-]?key\s*[:=]\s*[^\s]+/gi, "api_key=[REDACTED]")
      .replace(/token\s*[:=]\s*[^\s]+/gi, "token=[REDACTED]")
      .replace(/sk_[A-Za-z0-9_-]+/g, "sk_[REDACTED]");
  }
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry));
  if (typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (/token|secret|authorization|api[-_]?key/i.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeValue(val);
      }
    }
    return out;
  }
  return value;
}

function createLogger({ logFile, logMaxBytes } = {}) {
  const filePath = logFile ? path.resolve(logFile) : null;
  const maxBytes = Number.isFinite(logMaxBytes) && logMaxBytes > 0 ? logMaxBytes : 1_000_000;

  function rotateIfNeeded() {
    if (!filePath || !fs.existsSync(filePath)) return;
    const stat = fs.statSync(filePath);
    if (stat.size < maxBytes) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const rotated = `${filePath}.${stamp}`;
    fs.renameSync(filePath, rotated);
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    const files = fs
      .readdirSync(dir)
      .filter((file) => file.startsWith(`${base}.`))
      .sort()
      .reverse();
    for (const old of files.slice(5)) {
      try {
        fs.unlinkSync(path.join(dir, old));
      } catch {}
    }
  }

  function writeLine(line, level) {
    if (level === "ERROR") console.error(line);
    else if (level === "WARN") console.warn(line);
    else console.log(line);
    if (!filePath) return;
    try {
      rotateIfNeeded();
      fs.appendFileSync(filePath, `${line}\n`);
    } catch (err) {
      console.error("[print-agent] log write failed", err?.message || err);
    }
  }

  function log(level, message, meta) {
    const entry = {
      ts: new Date().toISOString(),
      level,
      msg: message,
      ...(meta ? sanitizeValue(meta) : {}),
    };
    writeLine(JSON.stringify(entry), level);
  }

  return {
    info: (message, meta) => log("INFO", message, meta),
    warn: (message, meta) => log("WARN", message, meta),
    error: (message, meta) => log("ERROR", message, meta),
  };
}

function normalizePrinterConfig(raw) {
  const type = String(raw?.type || raw?.connection_type || raw?.connectionType || "").toLowerCase();
  const paperWidth = Number(raw?.paperWidth || raw?.paper_width || 80);
  const address = String(raw?.address || "").trim();
  const host = raw?.host ? String(raw.host).trim() : "";
  const port = Number(raw?.port || 9100);
  const vendorId = raw?.vendor_id ?? raw?.vendorId;
  const productId = raw?.product_id ?? raw?.productId;
  return {
    type,
    paperWidth,
    address,
    host,
    port: Number.isInteger(port) && port > 0 ? port : 9100,
    vendorId: vendorId != null ? Number(vendorId) : null,
    productId: productId != null ? Number(productId) : null,
  };
}

function validateConfig(config, { requireToken = true } = {}) {
  const errors = [];
  const warnings = [];

  if (!config.apiBase) errors.push("api_base_missing");
  if (requireToken && !config.token) errors.push("agent_token_missing");

  const printers = config.printers || {};
  const stations = Object.keys(printers || {});
  if (!stations.length) errors.push("printer_mapping_missing");

  for (const station of stations) {
    const entry = normalizePrinterConfig(printers[station]);
    if (!entry.type) {
      errors.push(`printer_type_missing:${station}`);
      continue;
    }
    if (!PRINTER_TYPES.has(entry.type)) {
      errors.push(`printer_type_invalid:${station}`);
      continue;
    }
    if (entry.type === "lan") {
      if (!entry.address && !entry.host) errors.push(`printer_address_missing:${station}`);
    }
    if (entry.type === "usb" && (!entry.vendorId || !entry.productId)) {
      warnings.push(`usb_ids_missing:${station}`);
    }
    if (![58, 80].includes(entry.paperWidth)) {
      warnings.push(`paper_width_unusual:${station}`);
    }
    if (entry.type === "bluetooth") {
      warnings.push(`bluetooth_unsupported:${station}`);
    }
  }

  return { errors, warnings };
}

const ESC = 0x1b;
const GS = 0x1d;

function cmd(...bytes) {
  return Buffer.from(bytes);
}

function textLine(text = "") {
  return Buffer.from(`${text}\n`, "utf8");
}

function wrapText(text, width) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  const lines = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (next.length > width) {
      if (line) lines.push(line);
      if (word.length > width) {
        lines.push(word.slice(0, width));
        line = word.slice(width);
      } else {
        line = word;
      }
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function buildSeparator(width) {
  return "-".repeat(width);
}

function renderTicket(payload, paperWidth = 80) {
  const width = Number(paperWidth) === 58 ? 32 : 48;
  const header = payload?.header || {};
  const footer = payload?.footer || {};
  const items = Array.isArray(payload?.items) ? payload.items : [];

  const buffers = [];
  buffers.push(cmd(ESC, 0x40));
  buffers.push(cmd(ESC, 0x61, 0x01));
  buffers.push(cmd(GS, 0x21, 0x11));
  buffers.push(textLine(String(header.restaurant_name || "").toUpperCase()));
  buffers.push(cmd(GS, 0x21, 0x00));
  buffers.push(textLine(String(header.station_name || header.station_code || "").toUpperCase()));
  buffers.push(textLine(String(header.location_label || "").toUpperCase()));
  buffers.push(textLine(`PEDIDO #${header.order_id || ""}`.trim()));
  buffers.push(textLine(String(header.time || "")));
  buffers.push(cmd(ESC, 0x61, 0x00));
  buffers.push(textLine(buildSeparator(width)));

  for (const item of items) {
    const qty = Number(item?.quantity || 0);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const name = String(item?.name || "").toUpperCase();
    const title = `${qty}x ${name}`;
    wrapText(title, width).forEach((line) => buffers.push(textLine(line)));

    const notes = String(item?.notes || "").trim();
    if (notes) {
      wrapText(notes, width - 2).forEach((line) => buffers.push(textLine(`  ${line}`)));
    }

    const mods = Array.isArray(item?.modifiers) ? item.modifiers : [];
    for (const mod of mods) {
      const label = String(mod || "").trim();
      if (!label) continue;
      wrapText(`+ ${label}`, width - 2).forEach((line) => buffers.push(textLine(`  ${line}`)));
    }

    buffers.push(textLine(""));
  }

  buffers.push(textLine(buildSeparator(width)));
  buffers.push(cmd(ESC, 0x61, 0x01));
  buffers.push(textLine(String(footer.message || "ENVIADO PARA PRODUCAO").toUpperCase()));
  if (footer.staff) buffers.push(textLine(String(footer.staff || "")));
  buffers.push(cmd(ESC, 0x61, 0x00));
  buffers.push(cmd(ESC, 0x64, 0x03));
  buffers.push(cmd(GS, 0x56, 0x00));
  return Buffer.concat(buffers);
}

function parseLanAddress(address) {
  const raw = String(address || "").trim();
  if (!raw) return null;
  const [host, portRaw] = raw.split(":");
  const port = Number(portRaw || 9100);
  return {
    host,
    port: Number.isInteger(port) && port > 0 ? port : 9100,
  };
}

async function printLan(buffer, config) {
  const target = config.address ? parseLanAddress(config.address) : null;
  const host = target?.host || config.host;
  const port = target?.port || config.port || 9100;
  if (!host) throw Object.assign(new Error("lan_address_missing"), { code: "LAN_ADDRESS_MISSING" });

  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.write(buffer, (err) => {
        if (err) return reject(err);
        socket.end();
      });
    });
    socket.on("error", reject);
    socket.on("close", resolve);
  });
}

async function printUsb(buffer, config) {
  let escpos;
  let usbAdapter;
  try {
    escpos = await import("escpos");
    usbAdapter = await import("escpos-usb");
  } catch (err) {
    const error = new Error("USB printing requires escpos and escpos-usb (npm install).");
    error.code = "USB_MODULE_MISSING";
    throw error;
  }

  escpos = escpos.default || escpos;
  const USB = usbAdapter.default || usbAdapter;
  escpos.USB = USB;

  const vendorId = config.vendorId || config.vendor_id || config.vendorID;
  const productId = config.productId || config.product_id || config.productID;
  const device = vendorId && productId ? new escpos.USB(vendorId, productId) : new escpos.USB();
  const printer = new escpos.Printer(device);

  await new Promise((resolve, reject) => {
    device.open((err) => {
      if (err) return reject(err);
      printer.raw(buffer);
      printer.cut();
      printer.close();
      resolve();
    });
  });
}

async function printJob(job, printerMapping) {
  const payload = job?.payload || job?.payload_json || {};
  const stationCode = job?.station_code || payload?.header?.station_code;
  const mapping = stationCode ? printerMapping?.[stationCode] : null;
  if (!mapping) {
    const error = new Error("printer_mapping_missing");
    error.code = "PRINTER_MAPPING_MISSING";
    throw error;
  }

  const config = normalizePrinterConfig(mapping);
  const buffer = renderTicket(payload, config.paperWidth || 80);
  const type = config.type;

  if (type === "lan") {
    await printLan(buffer, config);
    return;
  }

  if (type === "usb") {
    await printUsb(buffer, config);
    return;
  }

  const error = new Error("printer_connection_unsupported");
  error.code = "CONNECTION_UNSUPPORTED";
  throw error;
}

async function fetchWithTimeout(url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function apiFetch(apiBase, token, path, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const headers = {
    "Content-Type": "application/json",
    ...(init.headers || {}),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchWithTimeout(`${apiBase}${path}`, { ...init, headers }, timeoutMs);
  return res;
}

function safeErrorMessage(err) {
  const code = err?.code || "PRINT_ERROR";
  const message = String(err?.message || "print_failed").slice(0, 200);
  return { code, message };
}

async function ackJob({ apiBase, token, jobId, status, errorCode, errorMessage, timeoutMs }) {
  const body = { status };
  if (errorCode) body.error_code = errorCode;
  if (errorMessage) body.error_message = errorMessage;
  const res = await apiFetch(
    apiBase,
    token,
    `/api/print/jobs/${jobId}/ack`,
    { method: "POST", body: JSON.stringify(body) },
    timeoutMs
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error("ack_failed");
    err.code = "ACK_FAILED";
    err.meta = { status: res.status, body: text.slice(0, 200) };
    throw err;
  }
}

async function fetchPendingJobs({ apiBase, token, limit, timeoutMs }) {
  const res = await apiFetch(apiBase, token, `/api/print/jobs/pending?limit=${limit || 20}`, {}, timeoutMs);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error("jobs_fetch_failed");
    err.code = "JOBS_FETCH_FAILED";
    err.meta = { status: res.status, body: text.slice(0, 200) };
    throw err;
  }
  const json = await res.json().catch(() => null);
  const jobs = Array.isArray(json?.jobs) ? json.jobs : [];
  return jobs;
}

async function heartbeat({ apiBase, token, timeoutMs }) {
  await apiFetch(apiBase, token, "/api/print/agents/heartbeat", { method: "POST" }, timeoutMs);
}

async function testLanConnection(address, timeoutMs = 2000) {
  const parsed = parseLanAddress(address);
  if (!parsed?.host) throw new Error("lan_address_invalid");
  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: parsed.host, port: parsed.port }, () => {
      socket.end();
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("lan_timeout"));
    }, timeoutMs);
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function listUsbDevices() {
  let usbAdapter;
  try {
    usbAdapter = await import("escpos-usb");
  } catch {
    const err = new Error("USB modules not installed");
    err.code = "USB_MODULE_MISSING";
    throw err;
  }
  const USB = usbAdapter.default || usbAdapter;
  if (typeof USB.findPrinter === "function") return USB.findPrinter();
  if (typeof USB.getDeviceList === "function") return USB.getDeviceList();
  if (USB?.USB?.getDeviceList) return USB.USB.getDeviceList();
  return [];
}

function buildTestPayload(stationCode) {
  const now = new Date();
  const timeLabel = now.toISOString().slice(11, 16);
  return {
    header: {
      restaurant_name: "MYCOFFEE",
      station_name: stationCode || "TESTE",
      station_code: stationCode,
      location_label: "TESTE",
      order_id: null,
      time: timeLabel,
      production_version: null,
    },
    items: [
      { name: "TESTE DE IMPRESSAO", quantity: 1, notes: "Sem sal", modifiers: ["+ Queijo"] },
    ],
    footer: {
      staff: os.userInfo().username || "",
      message: "TESTE DE IMPRESSAO",
    },
  };
}

async function commandDoctor(options) {
  const configPath = resolveConfigPath(options);
  const config = loadConfig({ configPath, allowMissing: false });
  const logger = createLogger({ logFile: config.logFile, logMaxBytes: config.logMaxBytes });

  const { errors, warnings } = validateConfig(config, { requireToken: false });

  logger.info("doctor_start", { apiBase: config.apiBase, configPath });
  logger.info("token_status", { token_status: config.token ? "present" : "absent" });

  if (errors.length) logger.error("doctor_errors", { errors });
  if (warnings.length) logger.warn("doctor_warnings", { warnings });

  const apiBase = pickApiBase(options, config.apiBase);
  if (apiBase && config.token) {
    try {
      const res = await apiFetch(
        apiBase,
        config.token,
        "/api/print/jobs/pending?limit=1",
        {},
        config.requestTimeoutMs
      );
      if (!res.ok) {
        logger.warn("api_auth_failed", { status: res.status });
      } else {
        logger.info("api_ok");
      }
    } catch (err) {
      logger.warn("api_unreachable", { message: err?.message || String(err) });
    }
  } else {
    logger.warn("api_check_skipped", { reason: "missing_token_or_api" });
  }

  const printers = config.printers || {};
  for (const [station, raw] of Object.entries(printers)) {
    const entry = normalizePrinterConfig(raw);
    if (entry.type === "lan") {
      const address = entry.address || (entry.host ? `${entry.host}:${entry.port}` : "");
      if (!address) continue;
      try {
        await testLanConnection(address, 1500);
        logger.info("lan_ok", { station, address });
      } catch (err) {
        logger.warn("lan_failed", { station, address, message: err?.message || String(err) });
      }
    }
    if (entry.type === "usb") {
      try {
        const devices = await listUsbDevices();
        logger.info("usb_devices", { station, count: devices.length });
      } catch (err) {
        logger.warn("usb_failed", { station, message: err?.message || String(err) });
      }
    }
  }

  if (errors.length) process.exit(1);
}

async function commandListUsb(options) {
  const configPath = resolveConfigPath(options);
  const config = loadConfig({ configPath, allowMissing: true });
  const logger = createLogger({ logFile: config.logFile, logMaxBytes: config.logMaxBytes });
  try {
    const devices = await listUsbDevices();
    logger.info("usb_list", { count: devices.length, devices });
  } catch (err) {
    logger.error("usb_list_failed", { message: err?.message || String(err) });
    process.exit(1);
  }
}

async function commandTest(options) {
  const stationCode = String(options.station || options.s || "").trim().toLowerCase();
  if (!stationCode) {
    console.error("Missing --station.");
    process.exit(1);
  }
  const configPath = resolveConfigPath(options);
  const config = loadConfig({ configPath, allowMissing: false });
  const logger = createLogger({ logFile: config.logFile, logMaxBytes: config.logMaxBytes });

  const mapping = config.printers?.[stationCode];
  if (!mapping) {
    logger.error("station_mapping_missing", { station: stationCode });
    process.exit(1);
  }

  try {
    const payload = buildTestPayload(stationCode);
    await printJob({ payload, station_code: stationCode }, config.printers);
    logger.info("test_print_ok", { station: stationCode });
  } catch (err) {
    logger.error("test_print_failed", { station: stationCode, message: err?.message || String(err) });
    process.exit(1);
  }
}

async function commandPair(options) {
  const code = String(options.code || "").trim().toUpperCase();
  if (!code) {
    console.error("Missing --code.");
    process.exit(1);
  }
  const configPath = resolveConfigPath(options);
  const config = loadConfig({ configPath, allowMissing: true });
  const logger = createLogger({ logFile: config.logFile, logMaxBytes: config.logMaxBytes });

  const apiBase = pickApiBase(options, config.apiBase);
  if (!apiBase) {
    logger.error("api_base_missing", { configPath });
    process.exit(1);
  }

  const name = String(options.name || "").trim() || null;
  try {
    const res = await apiFetch(
      apiBase,
      null,
      "/api/print/agents/pair",
      {
        method: "POST",
        body: JSON.stringify({ code, name }),
      },
      config.requestTimeoutMs
    );
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const error = (json && json.error) || "pair_failed";
      throw new Error(error);
    }

    const next = {
      apiBase,
      token: json?.token || config.token,
      pollIntervalMs: config.pollIntervalMs,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      requestTimeoutMs: config.requestTimeoutMs,
      logFile: config.logFile,
      logMaxBytes: config.logMaxBytes,
      printers: config.printers || {},
    };
    saveConfig(configPath, next);
    logger.info("paired", { configPath });
  } catch (err) {
    logger.error("pair_failed", { message: err?.message || String(err) });
    process.exit(1);
  }
}

async function commandRun(options) {
  const configPath = resolveConfigPath(options);
  let config = loadConfig({ configPath, allowMissing: false });
  const logger = createLogger({ logFile: config.logFile, logMaxBytes: config.logMaxBytes });

  if (options?.api || options?.apiBase || options?.["api-base"]) {
    config = { ...config, apiBase: pickApiBase(options, config.apiBase) };
  }

  const { errors } = validateConfig(config, { requireToken: true });
  if (errors.length) {
    logger.error("config_invalid", { errors });
    process.exit(1);
  }

  logger.info("agent_start", { apiBase: config.apiBase, configPath });

  let running = true;
  let lastHeartbeat = 0;
  let backoffIndex = 0;
  const pendingAcks = new Map();

  process.on("SIGINT", () => {
    running = false;
  });
  process.on("SIGTERM", () => {
    running = false;
  });

  async function attemptPendingAcks() {
    const now = Date.now();
    for (const [jobId, entry] of pendingAcks.entries()) {
      if (now - entry.lastAttempt < 2000) continue;
      try {
        await ackJob({
          apiBase: config.apiBase,
          token: config.token,
          jobId,
          status: entry.status,
          errorCode: entry.errorCode,
          errorMessage: entry.errorMessage,
          timeoutMs: config.requestTimeoutMs,
        });
        pendingAcks.delete(jobId);
        logger.info("ack_retry_ok", { jobId });
      } catch (err) {
        entry.lastAttempt = now;
        logger.warn("ack_retry_failed", { jobId, message: err?.message || String(err) });
      }
    }

    const ttl = 60 * 60 * 1000;
    for (const [jobId, entry] of pendingAcks.entries()) {
      if (now - entry.createdAt > ttl) pendingAcks.delete(jobId);
    }
  }

  while (running) {
    try {
      if (fs.existsSync(configPath)) {
        config = loadConfig({ configPath, allowMissing: false });
      }
      await attemptPendingAcks();
      const jobs = await fetchPendingJobs({
        apiBase: config.apiBase,
        token: config.token,
        limit: 20,
        timeoutMs: config.requestTimeoutMs,
      });

      for (const job of jobs) {
        if (pendingAcks.has(job.id)) continue;
        try {
          await printJob(job, config.printers || {});
          await ackJob({
            apiBase: config.apiBase,
            token: config.token,
            jobId: job.id,
            status: "printed",
            timeoutMs: config.requestTimeoutMs,
          });
          logger.info("job_printed", { jobId: job.id, station: job.station_code || null });
        } catch (err) {
          const { code, message } = safeErrorMessage(err);
          try {
            await ackJob({
              apiBase: config.apiBase,
              token: config.token,
              jobId: job.id,
              status: "error",
              errorCode: code,
              errorMessage: message,
              timeoutMs: config.requestTimeoutMs,
            });
            logger.warn("job_error", { jobId: job.id, code });
          } catch (ackErr) {
            pendingAcks.set(job.id, {
              status: "error",
              errorCode: code,
              errorMessage: message,
              createdAt: Date.now(),
              lastAttempt: Date.now(),
            });
            logger.error("ack_failed", { jobId: job.id, message: ackErr?.message || String(ackErr) });
          }
        }
      }

      const now = Date.now();
      if (now - lastHeartbeat > config.heartbeatIntervalMs) {
        lastHeartbeat = now;
        try {
          await heartbeat({ apiBase: config.apiBase, token: config.token, timeoutMs: config.requestTimeoutMs });
        } catch (err) {
          logger.warn("heartbeat_failed", { message: err?.message || String(err) });
        }
      }

      backoffIndex = 0;
    } catch (err) {
      logger.warn("loop_error", { message: err?.message || String(err) });
      backoffIndex = Math.min(backoffIndex + 1, BACKOFF_STEPS_MS.length - 1);
    }

    const delayMs = config.pollIntervalMs + (BACKOFF_STEPS_MS[backoffIndex] || 0);
    await delay(delayMs);
  }

  logger.info("agent_stopped");
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (options.help || command === "help") {
    printUsage();
    return;
  }

  switch (command) {
    case "doctor":
      await commandDoctor(options);
      break;
    case "list-usb":
      await commandListUsb(options);
      break;
    case "test":
      await commandTest(options);
      break;
    case "pair":
      await commandPair(options);
      break;
    case "run":
    case "":
      await commandRun(options);
      break;
    default:
      console.error(`Unknown command: ${command}`);
      printUsage();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("[print-agent] fatal", err?.message || err);
  process.exit(1);
});
