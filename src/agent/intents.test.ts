// Unit tests for the deterministic intent parser (docs/INTEGRATION_PLAN.md
// §4.1). The parser is the first stage of command handling and must be exact:
// anything it mis-parses never reaches the LLM fallback, so these tests pin
// every utterance shape the assistant supports, plus the normalisation rules
// (case, punctuation, polite filler) and the fallback-to-null behaviour for
// open-ended questions.

import { describe, it, expect } from 'vitest';
import { parseIntent } from './intents';

describe('parseIntent — calculate', () => {
  it('parses "what is" lead-ins', () => {
    expect(parseIntent('what is 17 times 23')).toEqual({ tool: 'calculate', expr: '17*23' });
    expect(parseIntent("what's 100 divided by 4")).toEqual({ tool: 'calculate', expr: '100/4' });
  });

  it('parses calculate/compute/evaluate leads', () => {
    expect(parseIntent('calculate 5 plus 3')).toEqual({ tool: 'calculate', expr: '5+3' });
    expect(parseIntent('evaluate (2 + 3) * 4')).toEqual({ tool: 'calculate', expr: '(2+3)*4' });
  });

  it('parses the longest lead first', () => {
    expect(parseIntent('what is the result of 9 squared')).toEqual({ tool: 'calculate', expr: '9^2' });
  });

  it('parses bare symbol expressions', () => {
    expect(parseIntent('2 + 2')).toEqual({ tool: 'calculate', expr: '2+2' });
    expect(parseIntent('17 x 23')).toEqual({ tool: 'calculate', expr: '17*23' });
  });

  it('rejects expressions that contain no digits', () => {
    // BARE_EXPR admits "x + x" (symbols only), but isMathExpr's digit guard
    // rejects it: variables are not math.
    expect(parseIntent('x + x')?.tool).not.toBe('calculate');
  });

  it('parses bare spoken-word expressions', () => {
    expect(parseIntent('100 divided by 4')).toEqual({ tool: 'calculate', expr: '100/4' });
    expect(parseIntent('5 squared')).toEqual({ tool: 'calculate', expr: '5^2' });
    expect(parseIntent('10 minus 7')).toEqual({ tool: 'calculate', expr: '10-7' });
    expect(parseIntent('2 to the power of 10')).toEqual({ tool: 'calculate', expr: '2^10' });
    expect(parseIntent('12 divided by 4 minus 1')).toEqual({ tool: 'calculate', expr: '12/4-1' });
  });

  it('parses "how much is" and modulo', () => {
    expect(parseIntent('how much is 6 times 7')).toEqual({ tool: 'calculate', expr: '6*7' });
    expect(parseIntent('what is 3 mod 7')).toEqual({ tool: 'calculate', expr: '3%7' });
  });

  it('does not treat words with digits as math when they are not', () => {
    // "2 apples" has a digit but no operator after conversion -> not math.
    expect(parseIntent('2 apples')).toBeNull();
    // A lone number is not an expression.
    expect(parseIntent('42')).toBeNull();
  });
});

describe('parseIntent — tetris', () => {
  it('opens tetris as a start command', () => {
    expect(parseIntent('open tetris')).toEqual({ tool: 'tetris', command: 'start', mode: 'marathon' });
    expect(parseIntent('start a tetris sprint')).toEqual({ tool: 'tetris', command: 'start', mode: 'sprint' });
    expect(parseIntent('play tetris in zen mode')).toEqual({ tool: 'tetris', command: 'start', mode: 'zen' });
    expect(parseIntent('start vibetrisimo ultra')).toEqual({ tool: 'tetris', command: 'start', mode: 'ultra' });
  });

  it('parses pause/resume/mute commands', () => {
    expect(parseIntent('pause the game')).toEqual({ tool: 'tetris', command: 'pause' });
    expect(parseIntent('resume the game')).toEqual({ tool: 'tetris', command: 'resume' });
    expect(parseIntent('mute the game')).toEqual({ tool: 'tetris', command: 'mute' });
    expect(parseIntent('unmute the game')).toEqual({ tool: 'tetris', command: 'unmute' });
    expect(parseIntent('tetris sound off')).toEqual({ tool: 'tetris', command: 'mute' });
  });

  it('does not treat "stop the game" as hush or start', () => {
    // "stop the game" is neither a host-bridge command nor a hush phrase; it
    // falls through to the LLM fallback (which can decide to pause).
    expect(parseIntent('stop the game')).toBeNull();
  });
});

describe('parseIntent — hush', () => {
  it('parses the hush phrases', () => {
    expect(parseIntent('stop talking')).toEqual({ tool: 'hush' });
    expect(parseIntent('shush')).toEqual({ tool: 'hush' });
    expect(parseIntent('be quiet')).toEqual({ tool: 'hush' });
    expect(parseIntent('shut up')).toEqual({ tool: 'hush' });
    expect(parseIntent("that's enough")).toEqual({ tool: 'hush' });
    expect(parseIntent('enough')).toEqual({ tool: 'hush' });
    expect(parseIntent('silence')).toEqual({ tool: 'hush' });
  });
});

describe('parseIntent — windows', () => {
  it('parses minimize/maximize/close/focus/restore', () => {
    expect(parseIntent('minimize files')).toEqual({ tool: 'window', target: 'files', action: 'minimize' });
    expect(parseIntent('maximize the terminal')).toEqual({
      tool: 'window',
      target: 'terminal',
      action: 'maximize',
    });
    expect(parseIntent('close the calculator window')).toEqual({
      tool: 'window',
      target: 'calculator',
      action: 'close',
    });
    expect(parseIntent('focus the editor')).toEqual({ tool: 'window', target: 'editor', action: 'focus' });
    expect(parseIntent('restore the game')).toEqual({ tool: 'window', target: 'game', action: 'restore' });
    expect(parseIntent('hide the files window')).toEqual({
      tool: 'window',
      target: 'files',
      action: 'minimize',
    });
    expect(parseIntent('switch to the files window')).toEqual({
      tool: 'window',
      target: 'files',
      action: 'focus',
    });
  });

  it('parses snap commands (not file moves)', () => {
    expect(parseIntent('snap files to the left')).toEqual({
      tool: 'window',
      target: 'files',
      action: 'snapLeft',
    });
    expect(parseIntent('move terminal to the right')).toEqual({
      tool: 'window',
      target: 'terminal',
      action: 'snapRight',
    });
  });
});

describe('parseIntent — theme and wallpaper', () => {
  it('parses theme switches', () => {
    expect(parseIntent('switch to dark mode')).toEqual({ tool: 'set_theme', theme: 'dark' });
    expect(parseIntent('set the theme to system')).toEqual({ tool: 'set_theme', theme: 'system' });
    expect(parseIntent('go light')).toEqual({ tool: 'set_theme', theme: 'light' });
    expect(parseIntent('make it dark')).toEqual({ tool: 'set_theme', theme: 'dark' });
    // A context word plus a colour name: "the light theme" is never a window.
    expect(parseIntent('set the light theme')).toEqual({ tool: 'set_theme', theme: 'light' });
    // The leading-verb form accepts "automatic" as the system theme.
    expect(parseIntent('go automatic')).toEqual({ tool: 'set_theme', theme: 'system' });
  });

  it('does not let "dark" steal a window command', () => {
    // "close the dark window" is a window close, not a theme switch.
    expect(parseIntent('close the dark window')).toEqual({ tool: 'window', target: 'dark', action: 'close' });
  });

  it('parses wallpaper changes', () => {
    expect(parseIntent('change the wallpaper to mountains')).toEqual({
      tool: 'set_wallpaper',
      name: 'mountains',
    });
    expect(parseIntent('set wallpaper to beach')).toEqual({ tool: 'set_wallpaper', name: 'beach' });
  });
});

describe('parseIntent — processes and apps', () => {
  it('parses process listings', () => {
    expect(parseIntent('list running apps')).toEqual({ tool: 'processes' });
    expect(parseIntent("what's running")).toEqual({ tool: 'processes' });
    expect(parseIntent('show me the running tasks')).toEqual({ tool: 'processes' });
  });

  it('parses app listings', () => {
    expect(parseIntent('what apps are installed')).toEqual({ tool: 'list_apps' });
    expect(parseIntent('list the apps')).toEqual({ tool: 'list_apps' });
    expect(parseIntent('what can you open')).toEqual({ tool: 'list_apps' });
  });

  it('parses process kills', () => {
    expect(parseIntent('kill the snake process')).toEqual({ tool: 'kill_process', target: 'snake' });
    expect(parseIntent('end the terminal')).toEqual({ tool: 'kill_process', target: 'terminal' });
  });
});

describe('parseIntent — file listing and search', () => {
  it('parses listings', () => {
    expect(parseIntent('ls')).toEqual({ tool: 'list_files' });
    expect(parseIntent('dir')).toEqual({ tool: 'list_files' });
    expect(parseIntent('list files')).toEqual({ tool: 'list_files' });
    expect(parseIntent('show me the files in documents')).toEqual({
      tool: 'list_files',
      path: 'documents',
    });
    expect(parseIntent("what's in downloads")).toEqual({ tool: 'list_files', path: 'downloads' });
  });

  it('parses searches', () => {
    expect(parseIntent('find the file called notes')).toEqual({ tool: 'find_file', name: 'notes' });
    expect(parseIntent('search for todo')).toEqual({ tool: 'find_file', name: 'todo' });
    expect(parseIntent('where is shopping.txt')).toEqual({ tool: 'find_file', name: 'shopping.txt' });
    expect(parseIntent('look for the recipe in documents')).toEqual({
      tool: 'find_file',
      name: 'recipe',
      in: 'documents',
    });
  });
});

describe('parseIntent — file creation', () => {
  it('parses folders', () => {
    expect(parseIntent('make a folder called projects')).toEqual({ tool: 'make_dir', name: 'projects' });
    expect(parseIntent('create a new directory named work')).toEqual({ tool: 'make_dir', name: 'work' });
  });

  it('parses files with and without content', () => {
    expect(parseIntent('create a file called notes.txt')).toEqual({
      tool: 'create_file',
      name: 'notes.txt',
    });
    expect(parseIntent('create a note saying buy milk')).toEqual({
      tool: 'create_file',
      name: 'notes.txt',
      content: 'buy milk',
    });
    expect(parseIntent('write a note called shopping saying eggs and milk')).toEqual({
      tool: 'create_file',
      name: 'shopping',
      content: 'eggs and milk',
    });
    expect(parseIntent('jot down buy milk')).toEqual({
      tool: 'create_file',
      name: 'notes.txt',
      content: 'buy milk',
    });
    expect(parseIntent('make a new file')).toEqual({ tool: 'create_file', name: 'notes.txt' });
    expect(parseIntent('create a file called todo with the text do the thing')).toEqual({
      tool: 'create_file',
      name: 'todo',
      content: 'do the thing',
    });
    // "called" buried mid-phrase still names the file: the regex lead-in only
    // strips it when it comes directly after "file".
    expect(parseIntent('create a file my notes called work')).toEqual({ tool: 'create_file', name: 'work' });
    // The "name: content" colon form.
    expect(parseIntent('create a file shopping: milk and eggs')).toEqual({
      tool: 'create_file',
      name: 'shopping',
      content: 'milk and eggs',
    });
  });
});

describe('parseIntent — file editing', () => {
  it('parses overwrites', () => {
    expect(parseIntent('overwrite notes.txt with all done')).toEqual({
      tool: 'overwrite_file',
      target: 'notes.txt',
      content: 'all done',
    });
    expect(parseIntent('replace the note saying done')).toEqual({
      tool: 'overwrite_file',
      target: 'note',
      content: 'done',
    });
  });

  it('parses appends', () => {
    expect(parseIntent('append to the note saying more')).toEqual({
      tool: 'append_file',
      target: 'note',
      content: 'more',
    });
    expect(parseIntent('add to notes.txt: hello')).toEqual({
      tool: 'append_file',
      target: 'notes.txt',
      content: 'hello',
    });
  });
});

describe('parseIntent — move, copy, trash', () => {
  it('parses moves and copies', () => {
    expect(parseIntent('move notes.txt to projects')).toEqual({
      tool: 'move',
      from: 'notes.txt',
      to: 'projects',
    });
    expect(parseIntent('copy todo.txt to backup.txt')).toEqual({
      tool: 'copy',
      from: 'todo.txt',
      to: 'backup.txt',
    });
  });

  it('parses trashes', () => {
    expect(parseIntent('delete notes.txt')).toEqual({ tool: 'trash', target: 'notes.txt' });
    expect(parseIntent('remove the todo file')).toEqual({ tool: 'trash', target: 'todo' });
    expect(parseIntent('trash shopping.txt')).toEqual({ tool: 'trash', target: 'shopping.txt' });
  });
});

describe('parseIntent — read and open', () => {
  it('parses reads', () => {
    expect(parseIntent('read the note')).toEqual({ tool: 'read_file', target: 'note' });
    expect(parseIntent('read notes.txt')).toEqual({ tool: 'read_file', target: 'notes.txt' });
    expect(parseIntent('read me the note')).toEqual({ tool: 'read_file', target: 'note' });
    expect(parseIntent('what does the note say')).toEqual({ tool: 'read_file', target: 'note' });
  });

  it('parses opens', () => {
    expect(parseIntent('open calculator')).toEqual({ tool: 'open_anything', target: 'calculator' });
    expect(parseIntent('launch the files app')).toEqual({ tool: 'open_anything', target: 'files' });
    expect(parseIntent('open the editor')).toEqual({ tool: 'open_anything', target: 'editor' });
    expect(parseIntent('run terminal')).toEqual({ tool: 'open_anything', target: 'terminal' });
  });

  it('parses bare app names', () => {
    expect(parseIntent('calculator')).toEqual({ tool: 'open_anything', target: 'calculator' });
    expect(parseIntent('settings')).toEqual({ tool: 'open_anything', target: 'settings' });
    expect(parseIntent('task manager')).toEqual({ tool: 'open_anything', target: 'taskmanager' });
  });
});

describe('parseIntent — normalisation', () => {
  it('is case and punctuation insensitive', () => {
    expect(parseIntent('OPEN CALCULATOR')).toEqual({ tool: 'open_anything', target: 'calculator' });
    expect(parseIntent('open calculator?')).toEqual({ tool: 'open_anything', target: 'calculator' });
    expect(parseIntent('open calculator, thanks')).toEqual({ tool: 'open_anything', target: 'calculator' });
  });

  it('strips polite lead-ins and tails', () => {
    expect(parseIntent('hey, can you please open Calculator?')).toEqual({
      tool: 'open_anything',
      target: 'calculator',
    });
    expect(parseIntent('please calculate 2 plus 2')).toEqual({ tool: 'calculate', expr: '2+2' });
    expect(parseIntent('I want you to open files')).toEqual({ tool: 'open_anything', target: 'files' });
    expect(parseIntent('could you close terminal')).toEqual({
      tool: 'window',
      target: 'terminal',
      action: 'close',
    });
    expect(parseIntent('okay assistant open tetris')).toEqual({
      tool: 'tetris',
      command: 'start',
      mode: 'marathon',
    });
  });

  it('strips wrapping quotes from captured names', () => {
    expect(parseIntent('create a file called "shopping list"')).toEqual({
      tool: 'create_file',
      name: 'shopping list',
    });
  });

  it('returns null for empty and filler-only input', () => {
    expect(parseIntent('')).toBeNull();
    expect(parseIntent('hello')).toBeNull();
    expect(parseIntent('   ')).toBeNull();
    expect(parseIntent('ok thanks')).toBeNull();
  });
});

describe('parseIntent — fallback', () => {
  it('returns null for open-ended questions (the LLM handles those)', () => {
    expect(parseIntent('tell me a joke')).toBeNull();
    expect(parseIntent('what is the airspeed velocity of an unladen swallow')).toBeNull();
    expect(parseIntent('sing a song')).toBeNull();
    expect(parseIntent('the thing')).toBeNull();
  });
});