const { Router } = require("express");
const {
  getTelemetryHealth,
  getTelemetryRollup,
  renderPrometheusMetrics,
  formatTelemetryReport,
  parsePeriod,
} = require("../lib/telemetry-analytics");

const router = Router();

router.get("/health", (_req, res) => {
  res.json(getTelemetryHealth());
});

router.get("/rollup", (req, res) => {
  res.json(getTelemetryRollup(parsePeriod(req.query.period)));
});

router.get("/report", (req, res) => {
  res.type("text/plain").send(formatTelemetryReport(parsePeriod(req.query.period)));
});

router.get("/prometheus", (_req, res) => {
  res.type("text/plain; version=0.0.4").send(renderPrometheusMetrics());
});

module.exports = router;
