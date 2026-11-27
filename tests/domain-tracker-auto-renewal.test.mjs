import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyAutomaticDomainRenewals, createAtlasServer } from "../server.mjs";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(value) {
  let bits = 0;
  let accumulator = 0;
  const bytes = [];
  for (const character of value.toUpperCase().replace(/[^A-Z2-7]/g, "")) {
    accumulator = (accumulator << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bytes.push((accumulator >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totp(secret) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest();
  const offset = digest.at(-1) & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, "0");
}

function domainRecord(id, expiresOn, autoRenew = "Oui", status = "active") {
  return {
    id,
    moduleId: "domain-tracker",
    schemaVersion: 1,
    organizationId: "org-atlas-demo",
    siteId: "",
    title: id,
    owner: "Équipe TI",
    status,
    expiresOn,
    reference: "Registraire QA",
    tags: [],
    summary: "",
    notes: "",
    updatedAt: "2026-10-01",
    details: { autoRenew },
    checklist: [],
  };
}

test("le renouvellement automatique avance les domaines à dix jours et rattrape les dates expirées", () => {
  const workspace = {
    moduleRecords: [
      domainRecord("due-in-ten-days", "2026-12-07"),
      domainRecord("already-expired", "2026-10-17"),
      domainRecord("not-due", "2026-12-08"),
      domainRecord("manual-renewal", "2026-10-17", "Non"),
      domainRecord("archived-domain", "2026-10-17", "Oui", "archived"),
      domainRecord("invalid-date", "17-10-2026"),
    ],
  };
  const changes = applyAutomaticDomainRenewals(workspace, { now: Date.parse("2026-11-27T12:00:00-05:00"), leadDays: 10 });
  assert.deepEqual(changes.map((change) => change.id), ["due-in-ten-days", "already-expired"]);
  assert.equal(workspace.moduleRecords[0].expiresOn, "2027-12-07");
  assert.equal(workspace.moduleRecords[1].expiresOn, "2027-10-17");
  assert.equal(workspace.moduleRecords[1].details.autoRenewedFrom, "2026-10-17");
  assert.equal(workspace.moduleRecords[2].expiresOn, "2026-12-08");
  assert.equal(workspace.moduleRecords[3].expiresOn, "2026-10-17");
  assert.equal(workspace.moduleRecords[4].expiresOn, "2026-10-17");
  assert.equal(workspace.moduleRecords[5].expiresOn, "17-10-2026");
});

test("le renouvellement conserve le calendrier et ramène le 29 février au dernier jour valide", () => {
  const workspace = { moduleRecords: [domainRecord("leap-day", "2028-02-29")] };
  const changes = applyAutomaticDomainRenewals(workspace, { now: Date.parse("2028-02-20T12:00:00-05:00"), leadDays: 10 });
  assert.equal(changes.length, 1);
  assert.equal(workspace.moduleRecords[0].expiresOn, "2029-02-28");
});

test("le planificateur persiste le renouvellement et son audit", async (context) => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), "trc-atlas-domain-renewal-"));
  const now = Date.parse("2026-11-27T12:00:00-05:00");
  const server = createAtlasServer({ host: "127.0.0.1", port: 9092, dataRoot, now: () => now, domainRenewalSchedulerIntervalMs: 20 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = "";
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  });

  async function request(route, { method = "GET", body, csrf } = {}) {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...(csrf ? { "x-atlas-csrf": csrf } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";", 1)[0];
    return { response, payload: await response.json() };
  }

  let result = await request("/api/setup", { method: "POST", body: { displayName: "Admin Domaines", username: "admin-domaines", password: "domain-renewal-test-password-2026" } });
  assert.equal(result.response.status, 201);
  result = await request("/api/login", { method: "POST", body: { username: "admin-domaines", password: "domain-renewal-test-password-2026" } });
  result = await request("/api/mfa/confirm", { method: "POST", body: { pendingToken: result.payload.pendingToken, code: totp(result.payload.secret) } });
  assert.equal(result.response.status, 200);
  const csrf = result.payload.csrf;

  result = await request("/api/workspace");
  result.payload.data.moduleRecords = [...(result.payload.data.moduleRecords || []), domainRecord("therisingcloud-domain", "2026-10-17")];
  result = await request("/api/workspace", { method: "PUT", csrf, body: { revision: result.payload.revision, data: result.payload.data } });
  assert.equal(result.response.status, 200);

  const deadline = Date.now() + 3000;
  let saved;
  while (Date.now() < deadline) {
    result = await request("/api/workspace");
    saved = result.payload.data.moduleRecords.find((record) => record.id === "therisingcloud-domain");
    if (saved?.expiresOn === "2027-10-17") break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(saved?.expiresOn, "2027-10-17");
  assert.equal(saved?.details?.autoRenewedFrom, "2026-10-17");

  let audit;
  while (Date.now() < deadline) {
    result = await request("/api/audit?limit=100");
    assert.equal(result.response.status, 200);
    audit = result.payload.entries.find((entry) => entry.action === "domain-auto-renewals-applied");
    if (audit) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(audit?.actor, "Atlas · Domain Tracker");
  assert.equal(audit?.details?.leadDays, 10);
  assert.equal(audit?.details?.records?.[0]?.nextExpiresOn, "2027-10-17");
});
