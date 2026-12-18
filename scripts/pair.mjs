// Runs INSIDE the evolution container (piped via stdin by pair.sh). Talks to Evolution on localhost only.
const { AUTHENTICATION_API_KEY: KEY, EVOLUTION_INSTANCE: I, EVOLUTION_INSTANCE_TOKEN: TOKEN, NUMBER = "" } = process.env;
const call = (method, path, body) =>
  fetch(`http://127.0.0.1:8080${path}`, {
    method,
    headers: { "content-type": "application/json", apikey: KEY },
    body: body && JSON.stringify(body),
  }).then((r) => r.json());
const state = async () => (await call("GET", `/instance/connectionState/${I}`))?.instance?.state;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await call("POST", "/instance/create", {
  instanceName: I, token: TOKEN, integration: "WHATSAPP-BAILEYS", qrcode: false,
  rejectCall: true, msgCall: "", groupsIgnore: false, alwaysOnline: false,
  readMessages: false, readStatus: false, syncFullHistory: false,
}); // fails harmlessly if it already exists

if ((await state()) === "open") { console.log("already connected"); process.exit(0); }

const c = await call("GET", `/instance/connect/${I}${NUMBER ? `?number=${NUMBER}` : ""}`);
if (NUMBER && c?.pairingCode) console.log(`Pairing code: ${c.pairingCode}  (WhatsApp > Linked devices > Link with phone number)`);
else if (c?.code) console.log(`QR:${c.code}`);
else { console.error("no code returned:", c?.message ?? c?.error ?? "unknown"); process.exit(1); }

console.log("Waiting for connection...");
for (let i = 0; i < 60; i++) {
  await sleep(3000);
  if ((await state()) === "open") { console.log("connected"); process.exit(0); }
}
console.error("timed out; run again"); process.exit(1);
