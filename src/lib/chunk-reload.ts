/**
 * An inline script for the root layout's <head>. During a rollout the old and the new pod run side
 * by side, so a page from one build can ask a pod of the other build for its /_next/static files and
 * get a 404 (the same outage took marketflow-ui down with "This page couldn't load" on 2026-12-01).
 * A tab left open across a release hits the same wall. When a /_next/static script or stylesheet
 * fails to load, or a chunk-load error is raised, the page reloads once to fetch the current build.
 *
 * It is inline because the failing chunk can be the layout itself, and then no React code ever runs.
 * At most one reload per 30 seconds, and none while offline, so a real outage never loops. The
 * sessionStorage key is the one shared-ui-lib's StaleChunkRecovery uses, so the two guards share
 * one cooldown and never reload twice in a row.
 */
export const CHUNK_RELOAD_SCRIPT = `(function(){
var K="cv-stale-chunk-reload-at",GAP=30000;
function reload(){if(navigator.onLine===false)return;try{var n=Date.now(),l=+(sessionStorage.getItem(K)||0);if(n-l<GAP)return;sessionStorage.setItem(K,String(n));}catch(_){return;}location.reload();}
function isChunk(m){return /ChunkLoadError|Loading (CSS )?chunk [^ ]+ failed|Failed to load chunk/i.test(String(m||""));}
window.addEventListener("error",function(e){var t=e.target,u=t&&(t.tagName==="SCRIPT"?t.src:t.tagName==="LINK"?t.href:"");if(u&&u.indexOf("/_next/static/")!==-1){reload();return;}if(isChunk(e.message)||(e.error&&isChunk(e.error.name+" "+e.error.message)))reload();},true);
window.addEventListener("unhandledrejection",function(e){var r=e.reason;if(r&&isChunk((r.name||"")+" "+(r.message||"")))reload();});
})();`;
