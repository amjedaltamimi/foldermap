// Resolves a file/folder name to an SVG icon from the Material Icon Theme
// (the same icon set VS Code users know: 1200+ icons for languages, frameworks and file types).

const ICON_BASE = '../../node_modules/material-icon-theme/icons/';

// Some languages are mapped by VS Code "language id" instead of by extension.
const EXT_TO_LANG = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact', ts: 'typescript', mts: 'typescript', cts: 'typescript',
  tsx: 'typescriptreact', py: 'python', pyw: 'python', pyi: 'python', html: 'html', htm: 'html', xhtml: 'html', css: 'css', scss: 'scss', sass: 'sass',
  less: 'less', json: 'json', jsonc: 'jsonc', json5: 'json5', md: 'markdown', markdown: 'markdown', mdx: 'mdx', java: 'java', c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', cs: 'csharp', go: 'go', rs: 'rust', php: 'php', rb: 'ruby', swift: 'swift',
  kt: 'kotlin', kts: 'kotlin', dart: 'dart', lua: 'lua', r: 'r', sql: 'sql', sh: 'shellscript', bash: 'shellscript', zsh: 'shellscript',
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', bat: 'bat', cmd: 'bat', xml: 'xml', yml: 'yaml', yaml: 'yaml', vue: 'vue',
  svelte: 'svelte', txt: 'plaintext', ini: 'ini', toml: 'toml', groovy: 'groovy', pl: 'perl', pm: 'perl', hs: 'haskell', scala: 'scala',
  clj: 'clojure', fs: 'fsharp', vb: 'vb', tex: 'latex', coffee: 'coffeescript', ex: 'elixir', exs: 'elixir', erl: 'erlang', jl: 'julia',
  m: 'objective-c', mm: 'objective-cpp', diff: 'diff', patch: 'diff', ipynb: 'jupyter', razor: 'razor', cshtml: 'razor', hbs: 'handlebars',
  pug: 'jade', twig: 'twig', dockerfile: 'dockerfile', makefile: 'makefile', graphql: 'graphql', gql: 'graphql', prisma: 'prisma', sol: 'solidity',
  tf: 'terraform', zig: 'zig', nim: 'nim', v: 'v', asm: 'asm', s: 'asm', properties: 'properties', log: 'log', csv: 'csv', astro: 'astro',
};

class IconResolver {
  constructor(m) {
    this.m = m;
    const lower = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toLowerCase(), v]));
    this.fileNames = lower(m.fileNames);
    this.fileExt = lower(m.fileExtensions);
    this.lang = m.languageIds || {};
    this.folderNames = lower(m.folderNames);
    this.folderOpen = lower(m.folderNamesExpanded);
    this.rootNames = lower(m.rootFolderNames);
    this.rootOpen = lower(m.rootFolderNamesExpanded);
    this.cache = new Map();
  }
  url(id) {
    const def = this.m.iconDefinitions[id];
    if (!def) return ICON_BASE + 'file.svg';
    return ICON_BASE + def.iconPath.split('/').pop();
  }
  file(name) {
    const lname = name.toLowerCase();
    let hit = this.cache.get('f:' + lname);
    if (hit) return hit;
    let id = this.fileNames[lname];
    if (!id) {
      // try compound extensions first: "app.test.ts" -> "test.ts" -> "ts"
      const parts = lname.split('.');
      for (let i = 1; i < parts.length && !id; i++) id = this.fileExt[parts.slice(i).join('.')];
      if (!id) {
        const ext = parts.length > 1 ? parts[parts.length - 1] : lname;
        const lang = EXT_TO_LANG[ext] || ext;
        id = this.lang[lang];
      }
    }
    hit = this.url(id || this.m.file);
    this.cache.set('f:' + lname, hit);
    return hit;
  }
  folder(name, open, isRoot) {
    const lname = name.toLowerCase();
    const key = `d:${lname}:${open ? 1 : 0}:${isRoot ? 1 : 0}`;
    let hit = this.cache.get(key);
    if (hit) return hit;
    let id;
    if (isRoot) id = open ? this.rootOpen[lname] || this.m.rootFolderExpanded : this.rootNames[lname] || this.m.rootFolder;
    else id = open ? this.folderOpen[lname] || this.m.folderExpanded : this.folderNames[lname] || this.m.folder;
    hit = this.url(id);
    this.cache.set(key, hit);
    return hit;
  }
}
window.IconResolver = IconResolver;
