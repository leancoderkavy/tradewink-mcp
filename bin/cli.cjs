#!/usr/bin/env node
const { warnIfUnsupportedNode } = require("./check-node.cjs");
warnIfUnsupportedNode("tradewink-mcp");
require("../dist/bridge.cjs");
