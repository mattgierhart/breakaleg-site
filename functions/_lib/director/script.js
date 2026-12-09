// @implements BR-037: checks a director's .breakaleg upload and summarises it for the portal.
// The app owns the format (ScriptFile in ScriptCore); here we only check what CONTRACT.md section 3 and 8 need.

export const MAX_SCRIPT_BYTES = 5 * 1024 * 1024;

export class ScriptError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** @returns {{ file: object, text: string, lineageID: string, title: string, characters: number, scenes: number }} */
export function checkScript(text) {
  if (typeof text !== 'string' || text.length === 0) throw new ScriptError('empty', 'That file is empty.');
  if (text.length > MAX_SCRIPT_BYTES) throw new ScriptError('too_big', 'That file is too big for a script (5 MB at most).');
  let file;
  try { file = JSON.parse(text); } catch { throw new ScriptError('not_breakaleg', 'That is not a Break a Leg script file. Upload a .breakaleg file from the app, or a PDF or Word file.'); }
  if (!file || file.format !== 'breakaleg-script' || typeof file.formatVersion !== 'number') {
    throw new ScriptError('not_breakaleg', 'That is not a Break a Leg script file. Upload a .breakaleg file from the app, or a PDF or Word file.');
  }
  const printed = file.history && file.history.asPrinted;
  if (!printed || !Array.isArray(printed.scenes)) throw new ScriptError('not_breakaleg', 'That script file is incomplete. Share it again from the app.');
  const lineageID = String(file.lineageID || printed.id || '');
  if (!lineageID) throw new ScriptError('not_breakaleg', 'That script file is incomplete. Share it again from the app.');
  return {
    file, text, lineageID,
    title: String(file.title || printed.title || ''),
    characters: Array.isArray(printed.characters) ? printed.characters.length : 0,
    scenes: printed.scenes.length,
  };
}
