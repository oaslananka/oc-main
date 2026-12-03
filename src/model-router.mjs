const FREE_MODEL = /^opencode\/[a-z0-9._-]+-free$/i;
export function freeModelCandidates(selected, allowedModels, allowFallback, discovered = null) {
  const allowed = [...allowedModels];
  if (!allowFallback) return [selected];
  const live = discovered ? new Set(discovered) : null;
  const free = allowed.filter(m => FREE_MODEL.test(m) && (!live || live.has(m)));
  return [...new Set([selected, ...free])].filter(m => allowed.includes(m) && FREE_MODEL.test(m) && (!live || live.has(m))).slice(0,3);
}
export function providerUnavailable({stdout="",stderr="",code=1}={}) {
  if (code === 0) return false;
  const errors=[];
  for (const line of String(stdout).split(/\r?\n/)) {
    try { const event=JSON.parse(line); if(event.type==="error") errors.push(JSON.stringify(event.error || event)); } catch {}
  }
  return /rate.limit|too many requests|\b429\b|quota|overloaded|model.not.found|model.+not.available|provider.+unavailable|service.unavailable|\b503\b|authentication|unauthori[sz]ed/i.test([stderr,...errors].join("\n"));
}
