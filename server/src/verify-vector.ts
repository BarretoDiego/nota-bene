import {
  computeVerificationCode,
  formatVerificationCode,
  PAIRING_TEST_VECTOR,
} from "./pairing.js";

const actual = computeVerificationCode(PAIRING_TEST_VECTOR.secret, PAIRING_TEST_VECTOR.nonce);
if (actual !== PAIRING_TEST_VECTOR.expectedCode) {
  console.error(
    `Pairing v2 vector FAILED: expected ${PAIRING_TEST_VECTOR.expectedCode}, got ${actual}`,
  );
  process.exit(1);
}

console.log(
  `Pairing v2 test vector OK: secret=${PAIRING_TEST_VECTOR.secret} nonce=${PAIRING_TEST_VECTOR.nonce} -> code=${actual} (${formatVerificationCode(actual)})`,
);
