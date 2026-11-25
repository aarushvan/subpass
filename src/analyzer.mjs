const identifier = /^[A-Za-z_][A-Za-z_0-9]*$/;
const number = /^(?:0[xX](?:(?:[\da-fA-F]+(?:\.[\da-fA-F]*)?|\.[\da-fA-F]+)[pP][+-]?\d+[fh]?|[\da-fA-F]+[ui]?)|(?:(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+)[fh]?|\d+[uifh]?)/;
const symbol = /^(?:>>=|<<=|->|\+\+|--|&&|\|\||\^\^|==|!=|<=|>=|[+*/%&|^=-]=|[{}()[\];,.?:!~+*/%&|^=<>@-])/;
const glslQualifiers = new Set([
  'const', 'in', 'out', 'inout', 'uniform', 'centroid', 'flat', 'smooth',
  'invariant', 'lowp', 'mediump', 'highp', 'layout',
]);
const wgslTemplates = /^(?:array|atomic|ptr|vec[234]|mat[234]x[234]|bitcast|texture_[a-z0-9_]+)$/;
const stages = new Set(['vertex', 'fragment', 'compute']);
const commonNames = 'if else for while switch case default break continue discard return true false struct const';
const glslReserved = new Set(`${commonNames} do uniform in out inout layout precision lowp mediump highp`.split(' '));
const wgslReserved = new Set(`${commonNames} fn let var alias override continuing loop const_assert enable requires diagnostic`.split(' '));
const assignments = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);
const binary = [
  ['||'], ['^^'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='],
  ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%'],
];
const precedence = new Map(binary.flatMap((group, index) => group.map(op => [op, index + 3])));
const textures = /^(?:texture(?:Proj|Lod|Offset|ProjOffset|LodOffset|ProjLod|ProjLodOffset|Grad|GradOffset|ProjGrad|ProjGradOffset|Gather|GatherOffset|GatherOffsets|Sample\w*|Load|GatherCompare|Store)?|texelFetch(?:Offset)?)$/;
const aluCalls = new Set((
  'abs acos acosh all any asin asinh atan atan2 atanh ceil clamp cos cosh cross degrees ' +
  'determinant distance dot dpdx dpdy dFdx dFdy exp exp2 faceforward floor fma fract frexp ' +
  'fwidth inverse inverseSqrt inversesqrt ldexp length log log2 max min mix mod modf normalize ' +
  'pow radians reflect refract round roundEven saturate select sign sin sinh smoothstep sqrt ' +
  'step tan tanh transpose trunc'
).split(' '));

export function shaderLanguage(filename) {
  return /\.wgsl$/i.test(filename) ? 'wgsl' : 'glsl';
}

function tokenize(source, wgsl, report) {
  const tokens = [];
  const directives = [];
  let cursor = 0;
  let line = 1;
  let column = 1;
  function advance(count) {
    for (let i = 0; i < count; i++) {
      if (source[cursor++] === '\n') {
        line++;
        column = 1;
      } else {
        column++;
      }
    }
  }
  while (cursor < source.length) {
    const begin = cursor;
    const pos = { line, column, start: cursor };
    const char = source[cursor];
    const pair = source.slice(cursor, cursor + 2);
    if (/\s/u.test(char)) {
      advance(1);
    } else if (pair === '//' || (!wgsl && char === '#')) {
      do {
        const end = source.indexOf('\n', cursor);
        advance((end === -1 ? source.length : end + 1) - cursor);
      } while (char === '#' && source[cursor - 2] === '\\' && cursor < source.length);
      if (char === '#') {
        const text = source.slice(begin + 1, cursor).trim();
        directives.push({ ...pos, text: text.replace(/\/\/[^\n]*|\/\*.*?\*\//g, '').trim() });
      }
    } else if (pair === '/*') {
      let depth = 1;
      advance(2);
      while (cursor < source.length && depth) {
        const next = source.slice(cursor, cursor + 2);
        if (next === '*/' || (wgsl && next === '/*')) {
          depth += next === '*/' ? -1 : 1;
          advance(2);
        } else {
          advance(1);
        }
      }
      if (depth) report(pos, 'Unterminated block comment');
    } else {
      const rest = source.slice(cursor);
      const word = /^[A-Za-z_]\w*/.exec(rest);
      const numeric = number.exec(rest);
      const punct = symbol.exec(rest);
      const value = (word ?? numeric ?? punct)?.[0];
      if (!value) {
        report(pos, `Unexpected character ${JSON.stringify(char)}`);
        advance(1);
      } else {
        let end = cursor + value.length;
        if (numeric) {
          const tail = /^[\w.]+/.exec(source.slice(end));
          const invalid = tail || (!wgsl && /[ih]$/i.test(value) && !/^0[xX]/.test(value));
          if (invalid) {
            end += tail?.[0].length ?? 0;
            report(pos, `Invalid numeric literal '${source.slice(begin, end)}'`);
          }
        }
        advance(end - cursor);
        tokens.push({ ...pos, value: source.slice(begin, end), end, numeric: Boolean(numeric) });
      }
    }
  }
  tokens.push({ line, column, start: cursor, end: cursor, value: '' });
  return { tokens, directives };
}

function checkDelimiters(tokens, report) {
  const stack = [];
  const open = { ')': '(', ']': '[', '}': '{' };
  let valid = true;
  for (const token of tokens) {
    if (['(', '[', '{'].includes(token.value)) stack.push(token);
    if (!Object.hasOwn(open, token.value)) continue;
    if (stack.at(-1)?.value === open[token.value]) {
      stack.pop();
    } else {
      valid = false;
      report(token, `Unexpected '${token.value}'`);
    }
  }
  for (const token of stack) {
    valid = false;
    report(token, `Unclosed '${token.value}'`);
  }
  return valid;
}

function glslDirectives(directives, first, report) {
  const versions = directives.filter(token => /^version\b/.test(token.text));
  if (!versions.length) report({ line: 1, column: 1 }, 'Expected #version 300 es');
  for (const token of versions) {
    if (!/^version\s+300\s+es$/.test(token.text)) report(token, 'Expected #version 300 es');
    if (token !== directives[0] || token.start > first.start) {
      report(token, '#version must be the first directive, before shader code');
    }
  }

  // Track literal on/off branches without guessing the values of driver macros.
  const stack = [];
  const inactive = [];
  let start = 0;
  let active = true;
  for (const token of directives) {
    if (!active) inactive.push([start, token.start]);
    const [name, ...args] = token.text.split(/\s+/);
    const condition = args.join(' ').replace(/[()\s]/g, '');
    if (['if', 'ifdef', 'ifndef'].includes(name)) {
      const known = name === 'if' && /^[01]$/.test(condition);
      stack.push({ token, parent: active, known, taken: known && condition === '1', elseSeen: false });
      active = active && (!known || condition === '1');
    } else if (name === 'else' || name === 'elif') {
      const branch = stack.at(-1);
      if (!branch || branch.elseSeen) {
        report(token, `Unexpected #${name}`);
      } else {
        branch.elseSeen = name === 'else';
        active = branch.parent && (!branch.known || (!branch.taken && condition !== '0'));
        if (branch.known && active && (name === 'else' || condition === '1')) branch.taken = true;
        if (name === 'elif' && !/^[01]$/.test(condition)) branch.known = false;
      }
    } else if (name === 'endif') {
      const branch = stack.pop();
      if (!branch) report(token, 'Unexpected #endif');
      else active = branch.parent;
    }
    start = token.start;
  }
  for (const branch of stack) report(branch.token, 'Unclosed preprocessor conditional');
  if (!active) inactive.push([start, Infinity]);
  return inactive;
}

class SyntaxFault extends Error {
  constructor(token, message) {
    super(message);
    this.token = token;
  }
}

class ShaderParser {
  constructor(tokens, wgsl, result) {
    this.tokens = tokens;
    this.wgsl = wgsl;
    this.result = result;
    this.index = 0;
    this.stopAt = -1;
  }

  get token() { return this.tokens[this.index]; }
  at(value) { return this.token.value === value; }

  take(value) {
    if (!this.at(value)) return false;
    this.index++;
    return true;
  }

  next() { return this.tokens[this.index++]; }
  fault(message, token = this.token) { throw new SyntaxFault(token, message); }

  expect(value, after) {
    if (!this.take(value)) this.fault(`Expected '${value}'`, after);
  }

  endStatement() {
    const last = this.tokens[this.index - 1];
    this.expect(';', this.token.line > last.line ? last : this.token);
  }

  name(label = 'identifier') {
    const reserved = this.wgsl ? wgslReserved : glslReserved;
    if (!identifier.test(this.token.value) || (label !== 'attribute name' && reserved.has(this.token.value))) {
      this.fault(`Expected ${label}`);
    }
    return this.next();
  }

  list(close, item, trailing = this.wgsl) {
    if (this.take(close)) return;
    do {
      if (trailing && this.take(close)) return;
      item();
    } while (this.take(','));
    this.expect(close);
  }

  groupEnd(start, left, right) {
    let depth = 0;
    for (let index = start; index < this.tokens.length; index++) {
      const { value } = this.tokens[index];
      if (value === left) depth++;
      if (value === right && --depth === 0) return index;
    }
    return -1;
  }

  template() {
    this.expect('<');
    const enclosing = this.stopAt;
    // A top-level '>' terminates a template argument expression. Grouped expressions
    // can still use comparison and shift operators inside the argument list.
    this.stopAt = this.index;
    try {
      do {
        this.expression();
      } while (this.take(',') && !this.token.value.startsWith('>'));
      if (!this.take('>')) {
        const token = this.token;
        if (token.value === '>=' || token.value === '>>=') {
          this.tokens.splice(this.index, 1, { ...token, value: '>', end: token.start + 1 }, {
            ...token, start: token.start + 1, column: token.column + 1, value: token.value.slice(1),
          });
          this.index++;
        } else this.fault("Expected '>'");
      }
    } finally {
      this.stopAt = enclosing;
    }
  }

  attributes() {
    const attributes = [];
    while (this.take('@')) {
      const token = this.name('attribute name');
      const args = [];
      const positions = [];
      if (this.take('(')) {
        if (this.at(')')) this.fault('Expected attribute argument');
        this.list(')', () => {
          const start = this.index;
          positions.push(this.token);
          this.expression();
          args.push(this.tokens.slice(start, this.index).map(t => t.value).join(' '));
        });
      }
      attributes.push({ name: token.value, token, args, positions });
    }
    return attributes;
  }

  type() {
    const start = this.index;
    this.name('type');
    if (this.wgsl && this.at('<')) this.template();
    if (!this.wgsl) this.arrays();
    return this.tokens.slice(start, this.index).map(t => t.value).join('');
  }

  arrays() {
    while (this.take('[')) {
      if (this.take(']')) continue;
      this.expression();
      this.expect(']');
    }
  }

  grouped(callback) {
    const old = this.stopAt;
    this.stopAt = -1;
    try {
      return callback();
    } finally {
      this.stopAt = old;
    }
  }

  atom() {
    const token = this.token;
    if (this.take('(')) {
      return this.grouped(() => {
        const kind = this.sequence();
        this.expect(')');
        return kind;
      });
    }
    if (['+', '-', '!', '~', '*', '&', '++', '--'].includes(token.value)) {
      if ((this.wgsl && ['+', '++', '--'].includes(token.value)) ||
          (!this.wgsl && ['*', '&'].includes(token.value))) {
        this.fault(`Unexpected unary operator '${token.value}'`);
      }
      this.next();
      this.result.complexity.alu++;
      this.postfix();
      return ['++', '--'].includes(token.value) ? 'increment' : 'value';
    }
    if (!token.numeric && !identifier.test(token.value)) this.fault('Expected expression');
    if (token.numeric) {
      this.next();
      return 'value';
    }
    if (/^(?:return|if|else|for|while|switch|break|continue|discard|fn|var|let|const)$/.test(token.value)) {
      this.fault('Expected expression');
    }
    this.next();
    if (this.wgsl && wgslTemplates.test(token.value) && this.at('<')) this.template();
    return token.value;
  }

  postfix(allowUpdate = false) {
    let kind = this.atom();
    for (;;) {
      if (this.take('(')) {
        if (textures.test(kind)) this.result.complexity.textureTaps++;
        if (aluCalls.has(kind)) this.result.complexity.alu++;
        this.grouped(() => this.list(')', () => this.expression()));
        kind = 'call';
      } else if (this.take('[')) {
        if (this.wgsl || !this.take(']')) {
          this.grouped(() => this.expression());
          this.expect(']');
        }
      } else if (this.take('.')) {
        this.name('member name');
        kind = 'value';
      } else if ((!this.wgsl || allowUpdate) && (this.take('++') || this.take('--'))) {
        this.result.complexity.alu++;
        return 'increment';
      } else {
        return kind;
      }
    }
  }

  expression(min = 1, allowAssignment = !this.wgsl) {
    let kind = this.postfix(this.wgsl && allowAssignment);
    for (;;) {
      let op = this.token.value;
      let width = 1;
      if (this.stopAt !== -1 && op.startsWith('>')) return kind;
      if (op === '<' || op === '>') {
        const next = this.tokens[this.index + 1];
        if (next.value === op && next.start === this.token.end) {
          op += op;
          width = 2;
        }
      }
      if (!this.wgsl && min <= 2 && this.take('?')) {
        this.result.complexity.branches++;
        this.sequence();
        this.expect(':');
        this.expression(2, allowAssignment);
        kind = 'value';
        continue;
      }
      const assign = assignments.has(op);
      const rank = assign && allowAssignment ? 1 : precedence.get(op);
      if (rank === undefined || rank < min || (this.wgsl && op === '^^')) return kind;
      this.index += width;
      if (op !== '=') this.result.complexity.alu++;
      this.expression(assign ? rank : rank + 1, allowAssignment && !this.wgsl);
      kind = assign ? 'assignment' : 'value';
    }
  }

  sequence() {
    let kind = this.expression();
    if (!this.wgsl) {
      while (this.take(',')) kind = this.expression();
    }
    return kind;
  }

  glslQualifiers() {
    const qualifiers = [];
    while (glslQualifiers.has(this.token.value)) {
      const { value } = this.next();
      qualifiers.push(value);
      if (value === 'layout') {
        this.expect('(');
        this.list(')', () => {
          this.name('layout qualifier');
          if (this.take('=')) this.expression();
        });
      }
    }
    return qualifiers;
  }

  glslType() {
    if (!this.take('struct')) return this.type();
    const name = this.at('{') ? '(anonymous struct)' : this.name('struct name').value;
    this.glslMembers();
    return name;
  }

  glslMembers() {
    this.expect('{');
    while (!this.take('}')) {
      this.glslQualifiers();
      this.glslType();
      do {
        this.name('member name');
        this.arrays();
      } while (this.take(','));
      this.endStatement();
    }
  }

  glslInitializer() {
    if (this.take('{')) {
      this.list('}', () => this.glslInitializer(), true);
    } else {
      this.expression();
    }
  }

  glslDeclaration(global = false) {
    if (this.take('precision')) {
      if (!['lowp', 'mediump', 'highp'].includes(this.token.value)) this.fault('Expected precision qualifier');
      this.next();
      this.type();
      this.endStatement();
      return;
    }
    const qualifiers = this.glslQualifiers();
    if (global && qualifiers.includes('layout') && this.take(';')) return;
    const struct = this.at('struct');
    const type = this.glslType();
    if (global && this.at('{') && qualifiers.some(q => ['uniform', 'in', 'out'].includes(q))) {
      const block = this.tokens[this.index - 1];
      this.glslMembers();
      const instance = this.at(';') ? block : this.name('block instance');
      this.arrays();
      this.endStatement();
      if (qualifiers.includes('uniform')) this.binding(instance, type, 'uniform');
      return;
    }
    if ((struct || qualifiers.includes('invariant')) && this.take(';')) return;
    const name = this.name('declaration name');
    if (global && this.take('(')) {
      const parameters = [];
      if (this.at('void') && this.tokens[this.index + 1].value === ')') this.next();
      this.list(')', () => {
        this.glslQualifiers();
        parameters.push(this.type());
        if (identifier.test(this.token.value)) this.next();
        this.arrays();
      });
      const prototype = this.take(';');
      this.result.functions.push({ name: name.value, line: name.line, returnType: type, prototype });
      if (!prototype && name.value === 'main') {
        if (type !== 'void' || parameters.length) this.fault('GLSL entry point must be void main()', name);
        this.result.entryPoints.push({ name: 'main', stage: 'fragment', line: name.line });
      }
      if (!prototype) this.block();
      return;
    }
    let variable = name;
    do {
      const start = this.index;
      this.arrays();
      if (global && qualifiers.includes('uniform')) {
        this.binding(variable, type, 'uniform', this.tokens.slice(start, this.index).map(t => t.value).join(''));
      }
      if (this.take('=')) this.glslInitializer();
      if (!this.take(',')) break;
      variable = this.name('declaration name');
    } while (true);
    this.endStatement();
  }

  binding(name, type, storage, array = '', attributes = []) {
    const binding = { name: name.value, type, line: name.line, storage };
    if (array) binding.array = array;
    if (attributes.length) {
      for (const attr of attributes) {
        if (attr.name === 'group' || attr.name === 'binding') {
          const index = attr.args[0];
          binding[attr.name] = /^\d+$/.test(index) ? Number(index) : index;
        }
      }
    }
    if (storage === 'uniform') this.result.uniforms.push(binding);
    if (/^(?:[iu]?sampler|texture_)/.test(type)) this.result.samplers.push(binding);
  }

  wgslVariable(global, attrs = []) {
    const { value: keyword } = this.next();
    let storage = '';
    if (keyword === 'var' && this.at('<')) {
      storage = this.tokens[this.index + 1].value;
      this.template();
    }
    const name = this.name('variable name');
    const type = this.take(':') ? this.type() : '';
    const initialized = this.take('=');
    if (initialized) this.expression();
    if ((!type && !initialized) || (['let', 'const'].includes(keyword) && !initialized)) {
      this.fault(`Expected ${type ? 'an initializer' : 'a type or initializer'}`, name);
    }
    if (global && keyword === 'var') this.binding(name, type, storage, '', attrs);
  }

  wgslDeclaration() {
    const attrs = this.attributes();
    const token = this.token;
    if (this.take('fn')) {
      const name = this.name('function name');
      this.expect('(');
      this.list(')', () => {
        this.attributes();
        this.name('parameter name');
        this.expect(':');
        this.type();
      });
      let returnType = 'void';
      if (this.take('->')) {
        this.attributes();
        returnType = this.type();
      }
      this.result.functions.push({ name: name.value, line: name.line, returnType, prototype: false });
      const stageAttrs = attrs.filter(attr => stages.has(attr.name));
      const sizes = attrs.filter(attr => attr.name === 'workgroup_size');
      if (stageAttrs.length > 1) this.fault('Entry point has multiple shader stages', stageAttrs[1].token);
      if (sizes.length > 1) this.fault('Duplicate @workgroup_size', sizes[1].token);
      const stage = stageAttrs[0];
      if (stage) {
        if (stage.args.length) this.fault(`@${stage.name} does not take arguments`, stage.token);
        const entry = { name: name.value, stage: stage.name, line: name.line };
        this.result.entryPoints.push(entry);
        if (stage.name === 'compute') {
          const attr = sizes[0];
          if (!attr || attr.args.length > 3 || !attr.args.length) {
            this.fault('Compute entry point requires @workgroup_size with 1 to 3 arguments', attr?.token ?? name);
          }
          const size = attr.args.map((value, index) => {
            const position = attr.positions[index];
            const literal = value.replace(/^- /, '-');
            if (/^-?(?:\d+|0x[\da-f]+)[iu]?$/i.test(literal)) {
              const negative = literal.startsWith('-');
              const number = Number(literal.replace(/^-|[iu]$/gi, ''));
              if (negative || !Number.isSafeInteger(number) || number === 0) {
                this.fault('Workgroup dimensions must be positive integers', position);
              }
              return number;
            }
            if (/^-?(?:\d|\.\d)/.test(literal) && !literal.includes(' ')) {
              this.fault('Workgroup dimensions must be positive integers', position);
            }
            return value;
          });
          while (size.length < 3) size.push(1);
          entry.workgroupSize = size;
          this.result.workgroupSizes.push({ name: name.value, line: attr.token.line, size });
        }
      }
      if (sizes.length && stage?.name !== 'compute') {
        this.fault('@workgroup_size is valid only for compute entry points', sizes[0].token);
      }
      this.block();
    } else if (this.take('struct')) {
      this.name('struct name');
      this.expect('{');
      if (this.at('}')) this.fault('Expected struct member');
      this.list('}', () => {
        this.attributes();
        this.name('member name');
        this.expect(':');
        this.type();
      });
    } else if (this.take('alias')) {
      this.name('alias name');
      this.expect('=');
      this.type();
      this.endStatement();
    } else if (this.take('enable') || this.take('requires')) {
      do this.name('extension name'); while (this.take(',') && !this.at(';'));
      this.endStatement();
    } else if (this.take('diagnostic')) {
      this.expect('(');
      this.name('diagnostic severity');
      this.expect(',');
      this.name('diagnostic rule');
      if (this.take('.')) this.name('diagnostic rule');
      this.take(',');
      this.expect(')');
      this.endStatement();
    } else if (this.take('const_assert')) {
      this.expression();
      this.endStatement();
    } else if (['const', 'var', 'override'].includes(token.value)) {
      this.wgslVariable(true, attrs);
      this.endStatement();
    } else if (!attrs.length && this.take(';')) {
      return;
    } else {
      this.fault('Expected WGSL module declaration');
    }
  }

  glslDeclarationAhead() {
    if (glslQualifiers.has(this.token.value) || this.at('struct')) return true;
    if (!identifier.test(this.token.value)) return false;
    let next = this.index + 1;
    while (this.tokens[next].value === '[') next = this.groupEnd(next, '[', ']') + 1;
    return identifier.test(this.tokens[next].value);
  }

  block() {
    this.expect('{');
    while (!this.take('}')) this.statement();
  }

  body() {
    if (this.wgsl) {
      this.attributes();
      this.block();
    } else {
      this.statement();
    }
  }

  condition() {
    if (this.wgsl) this.expression();
    else {
      this.expect('(');
      this.glslCondition();
      this.expect(')');
    }
  }

  glslCondition() {
    if (this.glslDeclarationAhead()) {
      this.glslQualifiers();
      this.glslType();
      this.name('condition variable');
      this.expect('=');
      this.glslInitializer();
    } else {
      this.sequence();
    }
  }

  forPart(declarations) {
    if (this.wgsl) {
      if (declarations && ['var', 'let', 'const'].includes(this.token.value)) this.wgslVariable(false);
      else this.wgslUpdate();
    } else {
      this.sequence();
    }
  }

  wgslUpdate() {
    const kind = this.expression(1, true);
    if (!['assignment', 'increment', 'call'].includes(kind)) {
      this.fault('Expected assignment, increment, or function call', this.tokens[this.index - 1]);
    }
  }

  statement() {
    if (this.wgsl) this.attributes();
    if (this.at('{')) {
      this.block();
    } else if (this.take('if')) {
      this.result.complexity.branches++;
      this.condition();
      this.body();
      if (this.take('else')) {
        if (this.wgsl && this.at('if')) this.statement();
        else this.body();
      }
    } else if (this.take('while')) {
      this.result.complexity.branches++;
      this.condition();
      this.body();
    } else if (this.take('for')) {
      this.result.complexity.branches++;
      this.expect('(');
      if (!this.wgsl && this.glslDeclarationAhead()) this.glslDeclaration();
      else if (!this.take(';')) {
        this.forPart(true);
        this.endStatement();
      }
      if (!this.take(';')) {
        if (this.wgsl) this.expression();
        else this.glslCondition();
        this.endStatement();
      }
      if (!this.take(')')) {
        this.forPart(false);
        this.expect(')');
      }
      this.body();
    } else if (!this.wgsl && this.take('do')) {
      this.result.complexity.branches++;
      this.body();
      this.expect('while');
      this.condition();
      this.endStatement();
    } else if (this.wgsl && (this.take('loop') || this.take('continuing'))) {
      if (this.tokens[this.index - 1].value === 'loop') this.result.complexity.branches++;
      this.body();
    } else if (this.take('switch')) {
      this.result.complexity.branches++;
      this.condition();
      if (this.wgsl) this.attributes();
      this.expect('{');
      while (!this.take('}')) {
        if (this.take('case')) {
          do {
            if (!this.wgsl || !this.take('default')) this.expression();
          } while (this.wgsl && this.take(',') && !this.at(':') && !this.at('{'));
        } else if (!this.take('default')) {
          if (this.wgsl) this.fault("Expected 'case' or 'default'");
          this.statement();
          continue;
        }
        if (this.wgsl) {
          this.take(':');
          this.body();
        } else this.expect(':');
      }
    } else if (this.take('return')) {
      if (!this.at(';')) this.sequence();
      this.endStatement();
    } else if (this.take('break')) {
      if (this.wgsl && this.take('if')) {
        this.result.complexity.branches++;
        this.expression();
      }
      this.endStatement();
    } else if (this.take('continue') || this.take('discard')) {
      this.endStatement();
    } else if (this.wgsl && ['var', 'let', 'const'].includes(this.token.value)) {
      this.wgslVariable(false);
      this.endStatement();
    } else if (this.wgsl && this.take('const_assert')) {
      this.expression();
      this.endStatement();
    } else if (!this.wgsl && this.glslDeclarationAhead()) {
      this.glslDeclaration();
    } else if (!this.take(';')) {
      if (this.wgsl) this.wgslUpdate();
      else this.sequence();
      this.endStatement();
    }
  }

  recover(start) {
    // Resume at the next module declaration after the failed declaration or body.
    for (let index = start; index < this.tokens.length - 1; index++) {
      const value = this.tokens[index].value;
      if (value === '(' || value === '[' || value === '{') {
        const end = this.groupEnd(index, value, { '(': ')', '[': ']', '{': '}' }[value]);
        if (end < 0) break;
        index = end;
        if (value === '{') return end + 1;
      } else if (value === ';') {
        return index + 1;
      }
    }
    return this.tokens.length - 1;
  }

  parse(report) {
    while (!this.at('')) {
      const start = this.index;
      try {
        if (this.wgsl) this.wgslDeclaration();
        else this.glslDeclaration(true);
      } catch (error) {
        if (!(error instanceof SyntaxFault)) throw error;
        report(error.token, error.message);
        this.index = this.recover(start);
      }
    }
  }
}

export function analyzeShader(source, { language = 'glsl' } = {}) {
  if (!['glsl', 'wgsl'].includes(language)) throw new TypeError(`Unknown shader language: ${language}`);
  const wgsl = language === 'wgsl';
  const result = {
    language, diagnostics: [], uniforms: [], samplers: [], functions: [],
    entryPoints: [], workgroupSizes: [],
    complexity: { branches: 0, textureTaps: 0, alu: 0, score: 0 },
  };
  const report = ({ line, column }, message) => {
    result.diagnostics.push({ severity: 'error', line, column, message });
  };
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lexical = [];
  let { tokens, directives } = tokenize(normalized, wgsl, (token, message) => lexical.push({ token, message }));
  let enabled = () => true;
  if (!wgsl) {
    const inactive = glslDirectives(directives, tokens[0], report);
    enabled = ({ start }) => !inactive.some(([begin, end]) => start >= begin && start < end);
    tokens = tokens.filter(token => !token.value || enabled(token));
  }
  for (const { token, message } of lexical) {
    if (enabled(token)) report(token, message);
  }
  if (checkDelimiters(tokens, report)) {
    new ShaderParser(tokens, wgsl, result).parse(report);
    if (!result.entryPoints.length && !result.diagnostics.length) {
      report(tokens[0], wgsl ? 'Expected a @vertex, @fragment, or @compute entry point' : 'Expected a void main() definition');
    }
  }
  const names = new Set();
  for (const entry of result.entryPoints) {
    if (names.has(entry.name)) report({ line: entry.line, column: 1 }, `Duplicate entry point '${entry.name}'`);
    names.add(entry.name);
  }
  const { branches, textureTaps, alu } = result.complexity;
  result.complexity.score = 4 * branches + 8 * textureTaps + alu;
  result.diagnostics.sort((a, b) => a.line - b.line || a.column - b.column);
  return result;
}
