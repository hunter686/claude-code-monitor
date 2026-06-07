#!/usr/bin/env node

const { formatTelemetryReport, parsePeriod } = require("../server/lib/telemetry-analytics");

const period = parsePeriod(process.argv[2] || "daily");
process.stdout.write(formatTelemetryReport(period));
