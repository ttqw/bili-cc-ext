const fs = require("fs");
for (const f of ["content.js", "offscreen.js"]) {
  let s = fs.readFileSync(f, "utf8");
  const n = (s.match(/\|\| "whisper"/g) || []).length;
  s = s.replace(/\|\| "whisper"/g, '|| "sensevoice"');
  fs.writeFileSync(f, s);
  console.log(f, "replaced", n, "occurrences of || \"whisper\" -> || \"sensevoice\"");
}
