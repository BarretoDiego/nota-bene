import assert from "node:assert/strict";
import test from "node:test";
import { parseHubRoute, parseInvite } from "../src/pairing-routes.js";
import { pairDevice, type HubRequest } from "../src/pairing-client.js";
import { meshOriginFromStatus } from "../src/mesh.js";
import { buildPairingUri, PAIRING_TEST_VECTOR } from "../src/pairing.js";
import { computeVerificationCodeWeb } from "../../web/src/lib/pairing.js";
import { computeVerificationCodeMobile } from "../../mobile/src/services/pairing.js";

const fp = "a".repeat(64);
const dnsOrigin = "https://biblioteca.mesh.example.org:8530";
const lanOrigin = "https://100.64.10.5:8530";
const { secret: pair, nonce, expectedCode } = PAIRING_TEST_VECTOR;

test("Tailscale, Headscale e domínio próprio compartilham a política TLS do sistema", () => {
  for (const origin of [dnsOrigin, "https://homelab.example.ts.net", "https://caderno.example.org"]) {
    assert.deepEqual(parseHubRoute(origin), { origin, requiresFingerprint: false });
    const invite = buildPairingUri({ name: "Caderno Hub", pair, urls: [origin] });
    assert.equal(parseInvite(invite).fp, undefined);
    assert.equal(parseInvite(invite).routes[0].origin, origin);
  }
  for (const host of ["192.168.0.7", "10.12.0.1", "172.16.0.1", "100.127.255.255", "169.254.7.1",
    "nota.local.", "[fc12::1]", "[fe80::1]", "[::ffff:100.64.0.1]", "[::1]"]) {
    const origin = `https://${host}:8530`;
    assert.equal(parseHubRoute(origin).requiresFingerprint, true);
    assert.throws(() => buildPairingUri({ name: "Hub", pair, urls: [origin] }), /fingerprint/i);
    assert.equal(parseInvite(buildPairingUri({ name: "Hub", pair, urls: [origin], fp })).fp, fp);
  }
  for (const url of ["http://100.64.0.1", "http://127.0.0.1", "https://user@hub.example.org",
    "https://caderno.example.org/v1", "https://host.example.org/?token=ignored"]) {
    assert.throws(() => parseHubRoute(url), /origem HTTPS/);
  }
  assert.deepEqual(parseHubRoute("http://127.0.0.1:4530", true), {
    origin: "http://127.0.0.1:4530", requiresFingerprint: false,
  });
});

test("descoberta do próprio nó usa MagicDNSSuffix de cada rede", () => {
  for (const suffix of ["example.ts.net", "mesh.example.org", "rede.example.net"]) {
    const status = { BackendState: "Running", CurrentTailnet: { MagicDNSSuffix: suffix, MagicDNSEnabled: true },
      Self: { DNSName: `hub.${suffix}.` } };
    assert.equal(meshOriginFromStatus(JSON.stringify(status)), `https://hub.${suffix}:8530`);
    assert.equal(meshOriginFromStatus(JSON.stringify({ ...status, BackendState: "Stopped" })), undefined);
    assert.equal(meshOriginFromStatus(JSON.stringify({ ...status, Self: { DNSName: "hub.example.com." } })), undefined);
  }
});

test("clientes web e mobile reproduzem o vetor de pareamento 625877", async () => {
  assert.equal(await computeVerificationCodeWeb(pair, nonce), expectedCode);
  assert.equal(computeVerificationCodeMobile(pair, nonce), expectedCode);
});

test("o cliente tenta as rotas na ordem do convite e persiste o token antes do ACK", async () => {
  const invite = parseInvite(buildPairingUri({ name: "Hub", pair, urls: [dnsOrigin, lanOrigin], fp }));
  const actions: string[] = [];
  await pairDevice({
    invite, device: "Teste", platform: "android", nonce, expectedCode,
    signal: new AbortController().signal,
    onCode: (code) => assert.equal(code, "625877"),
    connect: (origin, pin) => {
      actions.push(origin);
      assert.equal(pin, origin === lanOrigin ? fp : undefined);
      const request: HubRequest = async <T>(path: string) => {
        if (origin === dnsOrigin) throw new TypeError("Rota indisponível");
        if (path.endsWith("/ack")) {
          assert.equal(actions.at(-1), "persist");
          actions.push("ack");
          return { ok: true } as T;
        }
        if (path.endsWith("/claim")) {
          return { requestId: "c".repeat(32), code: expectedCode, expiresInSec: 120 } as T;
        }
        return { status: "approved", role: "friend", deviceId: "friend", token: "d".repeat(64) } as T;
      };
      return request;
    },
    persist: (session) => {
      assert.equal(session.fingerprint, fp);
      assert.equal(session.serverUrl, lanOrigin);
      actions.push("persist");
    },
  });
  assert.deepEqual(actions, [dnsOrigin, lanOrigin, "persist", "ack"]);
});

test("código divergente aborta antes do polling ou de outra rota", async () => {
  const invite = parseInvite(buildPairingUri({ name: "Hub", pair, urls: [dnsOrigin, lanOrigin], fp }));
  let count = 0;
  await assert.rejects(pairDevice({
    invite, device: "Teste", platform: "web", nonce, expectedCode,
    signal: new AbortController().signal,
    onCode: () => assert.fail("Código incorreto aceito"),
    connect: () => async <T>() => {
      count++;
      return { requestId: "c".repeat(32), code: "000000", expiresInSec: 120 } as T;
    },
    persist: () => assert.fail("Token persistido com código incorreto"),
  }), /divergente/);
  assert.equal(count, 1);
});
