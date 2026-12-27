#!/usr/bin/env node
// MCP stdio server: spec catalog (6 verbs + guide + undo), same core as
// the CLI. Returns text + local file paths, never base64. Live socket
// auto-discovery happens inside the CLI this delegates to.
import readline from 'node:readline'; import fs from 'node:fs'; import { execFileSync } from 'node:child_process';
import path from 'node:path'; import { fileURLToPath } from 'node:url';
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'folio.mjs');
const INLINE_DEFAULT = process.argv.includes('--inline-images');
export const INSTRUCTIONS = `Folio Collage is a desktop photo collage editor. Use folio_* tools to curate photos, pick layouts, and refine crops visually. Workflow: 1. folio_state — pages, frames, locks, live selection, QA warnings. 2. folio_photos/folio_contact with server-side filters (date, month, rating, orientation, unused_only); never inspect full-res photos. 3. Batch changes in one folio_edit (place, swap, crop, layout, clear, page_add, page_setup) with look:true; smart-crop runs automatically on place. 4. Respect locked frames/pages. Use folio_look on one frame to see dimmed overflow before tweaking pan_x/pan_y (-1..1) and zoom (>=1); slack shows travel per axis. 5. Fix warnings before folio_export.`;
const filterProps = {
  date_from: { type: 'string', description: 'YYYY-MM-DD inclusive' },
  date_to: { type: 'string', description: 'YYYY-MM-DD inclusive' },
  month: { type: 'string', description: 'YYYY-MM or MM' },
  min_rating: { type: 'number' },
  orientation: { type: 'string', enum: ['landscape', 'portrait', 'square'] },
  unused_only: { type: 'boolean' },
  limit: { type: 'number' }, offset: { type: 'number' },
};
const TOOLS = [
  { name: 'folio_state', description: 'Compact project state: pages pgN, frames fN (page-scoped), photos pN, locks, live selection, normalized pan [-1,1]/zoom>=1, slack, smart reason, QA warnings. Omit project when Folio is open live.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' } } } },
  { name: 'folio_photos', description: 'Filtered candidate photos (server-side filters). Pass dir and/or project; project-only lists the library with stable pN ids.',
    inputSchema: { type: 'object', properties: { dir: { type: 'string' }, project: { type: 'string' }, ...filterProps } } },
  { name: 'folio_contact', description: 'Labelled contact sheet image (<=1024px wide) of filtered candidates — view it to choose photos. Returns a file path.',
    inputSchema: { type: 'object', properties: { dir: { type: 'string' }, project: { type: 'string' }, out: { type: 'string' }, inline: { type: 'boolean' }, ...filterProps }, required: ['out'] } },
  { name: 'folio_look', description: 'Render a page with fN/pN/lock overlay, or one frame (frame:"f3") with dimmed uncropped overflow. View it to judge positioning/crops. Returns a file path.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, page: { type: 'string' }, frame: { type: 'string' }, out: { type: 'string' }, inline: { type: 'boolean' } }, required: ['out'] } },
  { name: 'folio_edit', description: 'Atomic batch of ops: place{frame,photo,smart?,pan_x?,pan_y?,zoom?} (smart-crops by default), swap{a,b}, crop{frame,pan_x,pan_y,zoom} absolute or {pan_delta,zoom_mult}, clear{frame}, layout{template}, auto{mode:smart|bsp|harmonious,count,seed}, split{frame,dir}, merge{a,b}, page_add{template?,name?}, page_setup{scope:project|page|apply_all|reset,set?}. Optional page per op (default active). Locked frames/pages refuse. look:true renders after.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, ops: { type: 'array' }, look: { type: 'boolean' }, page: { type: 'string' }, out: { type: 'string' }, base_rev: { type: 'string' }, inline: { type: 'boolean' } }, required: ['ops'] } },
  { name: 'folio_export', description: 'Clean full-resolution render (all pages unless page given). Returns output path(s).',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, page: { type: 'string' }, out: { type: 'string' } }, required: ['out'] } },
  { name: 'folio_undo', description: 'Undo the last headless edit batch (snapshot restore) or live agent batch.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' } } } },
  { name: 'folio_guide', description: 'The condensed agent manual (~120 words).',
    inputSchema: { type: 'object', properties: {} } },
];
function call(name, a) {
  const run = (...x) => execFileSync('node', [CLI, ...x], { encoding: 'utf8' }).trim();
  const flags = [];
  const add = (flag, v) => { if (v !== undefined && v !== null) flags.push(flag, String(v)); };
  const filterFlags = () => {
    add('--date-from', a.date_from); add('--date-to', a.date_to); add('--month', a.month);
    add('--min-rating', a.min_rating); add('--orientation', a.orientation);
    if (a.unused_only) flags.push('--unused-only');
    add('--limit', a.limit); add('--offset', a.offset);
    if (a.project) add('--project', a.project);
  };
  switch (name) {
    case 'folio_guide': return INSTRUCTIONS;
    case 'folio_state': return run('state', ...(a.project ? [a.project] : []));
    case 'folio_photos': filterFlags(); return run('photos', ...(a.dir ? [a.dir] : []), ...flags);
    case 'folio_contact': filterFlags(); return run('contact', ...(a.dir ? [a.dir] : []), '--out', a.out, ...flags);
    case 'folio_look': return run('look', ...(a.project ? [a.project] : []),
      ...(a.page ? ['--page', a.page] : []), ...(a.frame ? ['--frame', a.frame] : []), '--out', a.out);
    case 'folio_edit': return run('edit', ...(a.project ? [a.project] : []),
      JSON.stringify({ ops: a.ops, look: Boolean(a.look), page: a.page, base_rev: a.base_rev }),
      ...(a.look || a.out ? ['--out', a.out || 'look.jpg'] : []));
    case 'folio_export': return run('export', ...(a.project ? [a.project] : []),
      ...(a.page ? ['--page', a.page] : []), '--out', a.out);
    case 'folio_undo': return run('undo', ...(a.project ? [a.project] : []));
    default: throw new Error(`unknown tool ${name} (have ${TOOLS.map(t => t.name).join(', ')})`);
  }
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const reply = r => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...r }) + '\n');
  try {
    if (m.method === 'initialize') reply({ result: {
      protocolVersion: m.params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} }, serverInfo: { name: 'folio', version: '0.2' },
      instructions: INSTRUCTIONS } });
    else if (m.method === 'notifications/initialized') { /* no reply */ }
    else if (m.method === 'tools/list') reply({ result: { tools: TOOLS } });
    else if (m.method === 'tools/call') {
      const a = m.params.arguments || {};
      const text = call(m.params.name, a);
      const content = [{ type: 'text', text }];
      if (a.inline || INLINE_DEFAULT) {
        try {
          const parsed = JSON.parse(text);
          const imgPath = parsed.out || parsed.render?.out;
          if (imgPath && fs.existsSync(imgPath))
            content.push({ type: 'image', data: fs.readFileSync(imgPath).toString('base64'), mimeType: 'image/jpeg' });
        } catch { /* path-only fallback */ }
      }
      reply({ result: { content } });
    }
    else if (m.id !== undefined) reply({ error: { code: -32601, message: 'unknown method ' + m.method } });
  } catch (e) {
    const text = e.stdout?.toString().trim() || JSON.stringify({ error: e.message });
    reply({ result: { content: [{ type: 'text', text }], isError: true } });
  }
});
