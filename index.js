'use strict';
const { createRouter, firstJson } = require('./src/router.js');
const { createHealth, failKind } = require('./src/health.js');
const { openaiCompatible } = require('./src/openai-compatible.js');

module.exports = { createRouter, createHealth, openaiCompatible, firstJson, failKind };
