#!/usr/bin/env node
const { warnIfUnsupportedNode } = require("./check-node.cjs");
warnIfUnsupportedNode("tradewink-mcp-setup");
import("../dist/setup.js");
