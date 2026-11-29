"use strict";

const REQUIRED = "^22.23.4 || ^24.22.1 || >=26.12.1";

function nodeMeetsSecurityFloor(version = process.versions.node) {
  const [maj, min, pat] = version.split(".").map(Number);
  return (
    (maj === 22 && (min > 23 || (min === 23 && pat >= 4))) ||
    (maj === 24 && (min > 22 || (min === 22 && pat >= 1))) ||
    maj > 26 ||
    (maj === 26 && (min > 12 || (min === 12 && pat >= 1)))
  );
}

function warnIfUnsupportedNode(binName) {
  if (nodeMeetsSecurityFloor()) {
    return;
  }
  console.error(
    `${binName}: Node ${process.versions.node} is outside ${REQUIRED} (Oct 2026 security floor). Continue at your own risk.`,
  );
}

module.exports = { REQUIRED, nodeMeetsSecurityFloor, warnIfUnsupportedNode };
