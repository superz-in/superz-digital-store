// Zero-dependency server for the Render Web Service option.
// Serves public/index.html and a /health endpoint for keep-alive pings
// (UptimeRobot / cron-job.org every 5-10 minutes).
const http = require("http");
const fs = require("fs");
const path = require("path");

const port = process.env.PORT || 3000;
const indexFile = fs.existsSync(path.join(__dirname, "public", "index.html")) ? path.join(__dirname, "public", "index.html") : path.join(__dirname, "index.html");

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, service: "superz-digital-store" }));
  }
  fs.readFile(indexFile, (err, data) => {
    if (err) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      return res.end("Server error");
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(data);
  });
});

server.listen(port, () => console.log(`Superz Store running on port ${port}`));
