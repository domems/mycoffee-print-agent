# MyCoffee Print Agent (ESC/POS)

Local agent that polls the MyCoffee backend for print jobs and sends them to ESC/POS printers.

Cafe guide: `docs/printing/README.md`

## Requirements
- Node.js 18+
- Network access to the backend API
- Printer reachable via LAN (port 9100) or USB

## Install Node.js
1) Go to https://nodejs.org/en/download/ and pick the LTS version.
2) Windows: download the .msi installer and click Next/Finish.
3) macOS: download the .pkg installer and install it.
4) Linux: use your distro package manager or nvm (recommended).
5) Verify:
```bash
node -v
npm -v
```

## Install
```bash
cd tools/print-agent
npm install
```

## Recommended usage (cafe-friendly)
Always use `npx` so commands are consistent:
```bash
npx mycoffee-agent <command> --config ./config.json
```

Optional: expose the `mycoffee-agent` command globally:
```bash
npm link
```

## Config (recommended)
Create `config.json` (see `config.example.json`). Example:
```json
{
  "apiBase": "https://api.mycoffee.pt",
  "token": "PASTE_TOKEN_HERE",
  "pollIntervalMs": 2500,
  "heartbeatIntervalMs": 30000,
  "requestTimeoutMs": 5000,
  "logFile": "./mycoffee-agent.log",
  "logMaxBytes": 1000000,
  "printers": {
    "kitchen": { "type": "lan", "address": "192.168.1.50:9100", "paperWidth": 80 },
    "bar": { "type": "usb", "vendorId": "0x04b8", "productId": "0x0e15", "paperWidth": 58 }
  }
}
```

Security:
- `config.json` contains the agent token. Do not share it.
- Logs never print the token.

## Pairing (recommended)
Generate a pairing code in Admin > Printing, then run:
```bash
npx mycoffee-agent pair --code ABCD1234 --api https://api.mycoffee.pt --config ./config.json --name "Kitchen Agent"
```
The agent stores the token inside `config.json` and does not print it.

## Commands
```bash
npx mycoffee-agent doctor --config ./config.json
npx mycoffee-agent list-usb --config ./config.json
npx mycoffee-agent test --station kitchen --config ./config.json
npx mycoffee-agent run --config ./config.json
```

## Environment (optional)
If you do not use `config.json`, you can set:
```bash
export API_BASE="https://api.mycoffee.pt"
export AGENT_TOKEN="..."
export PRINTER_MAPPING='{"kitchen": {"type":"lan","address":"192.168.1.50:9100","paperWidth":80}}'
```

## Notes
- Tickets are kitchen-friendly (no prices/totals).
- USB printing requires `escpos` + `escpos-usb` and OS permissions.
- LAN printing uses raw socket on port 9100.

## Troubleshooting
- If jobs stay pending:
  - `npx mycoffee-agent doctor --config ./config.json`
- If LAN fails:
  - Verify IP/port 9100, firewall, and network.
- If USB fails:
  - `npx mycoffee-agent list-usb --config ./config.json`
  - Verify vendor/product IDs and OS permissions.

## Technical note
For debugging only, you can run the entrypoint directly:
```bash
node index.js doctor --config ./config.json
```
