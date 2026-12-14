import {
  verifyRebootFixture,
  testRebootDPAPI,
} from "./fixtures/r2-reboot-fixture.mjs";
if (process.argv.includes("--dpapi-selftest"))
  console.log(JSON.stringify(await testRebootDPAPI()));
else await verifyRebootFixture();
