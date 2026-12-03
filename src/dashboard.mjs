import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");
function digest(value) { return createHash("sha256").update(String(value || "")).digest(); }
export function dashboardAuthorized(header, token) {
  if (!token || typeof header !== "string" || !header.startsWith("Basic ")) return false;
  try {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    return colon >= 0 && decoded.slice(0,colon) === "operator" &&
      timingSafeEqual(digest(decoded.slice(colon+1)), digest(token));
  } catch { return false; }
}
export function serveDashboard(req,res,{store,token}) {
  const path = req.url?.split("?")[0];
  if (!["/dashboard","/dashboard/","/dashboard/api/tasks"].includes(path)) return false;
  const headers = {
    "Cache-Control":"no-store",
    "X-Content-Type-Options":"nosniff",
    "X-Frame-Options":"DENY",
    "Referrer-Policy":"no-referrer",
    "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
  if (!token) { res.writeHead(404,headers); res.end("Not found"); return true; }
  if (req.method !== "GET") { res.writeHead(405,{...headers,Allow:"GET"});res.end("Method not allowed");return true; }
  if (!dashboardAuthorized(req.headers.authorization,token)) {
    res.writeHead(401,{...headers,"WWW-Authenticate":'Basic realm="OC Main", charset="UTF-8"'});
    res.end("Authentication required"); return true;
  }
  if (path === "/dashboard/api/tasks") {
    let snapshot;
    try { snapshot=JSON.stringify(store.snapshot()); } catch { res.writeHead(503,headers);res.end("Task store unavailable");return true; }
    res.writeHead(200,{...headers,"Content-Type":"application/json; charset=utf-8"});
    res.end(snapshot);
  } else {
    res.writeHead(200,{...headers,"Content-Type":"text/html; charset=utf-8"});
    res.end(html);
  }
  return true;
}
