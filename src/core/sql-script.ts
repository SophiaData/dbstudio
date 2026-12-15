/**
 * 方言级 SQL 脚本切分与源码位置。
 *
 * 这层只处理脚本语法边界，不执行 SQL，也不依赖 DOM 或 IPC。执行器拿到
 * `SqlScriptStatement` 后可以直接使用 parser 产出的行号，避免再次通过片段
 * 搜索猜测错误位置。
 */

export interface SqlScriptStatement {
  readonly index: number
  readonly sql: string
  readonly startOffset: number
  readonly endOffset: number
  readonly startLine: number
  readonly endLine: number
}

export interface SqlScriptRules {
  readonly lineCommentPrefixes: readonly string[]
  readonly blockComment: { readonly start: string; readonly end: string }
  readonly supportsDollarQuotedStrings: boolean
  readonly supportsBeginEndBlocks: boolean
  readonly statementTerminators: readonly string[]
  /** SQLite: `[name]` 是标识符，内部的分号不是语句边界。 */
  readonly supportsBracketIdentifiers?: boolean
  /** SQLite / MySQL: `` `name` `` 是标识符，内部的分号不是语句边界。 */
  readonly supportsBacktickIdentifiers?: boolean
  /** PostgreSQL: E 前缀字符串内的反斜杠转义单引号，转义后的引号不结束字符串。 */
  readonly supportsEscapeStrings?: boolean
  /** MySQL：当前会话启用反斜杠转义为 true，NO_BACKSLASH_ESCAPES 为 false；未探测时保持 undefined。 */
  readonly supportsBackslashEscapes?: boolean
  /** PostgreSQL: 块注释可嵌套, 结束标记只关闭最内层. */
  readonly supportsNestedBlockComments?: boolean
  /** MySQL: DELIMITER directives select a multi-character routine terminator. */
  readonly supportsDelimiterDirectives?: boolean
}

export const SQLITE_SCRIPT_RULES: SqlScriptRules = {
  lineCommentPrefixes: ['--'],
  blockComment: { start: '/*', end: '*/' },
  supportsDollarQuotedStrings: false,
  supportsBeginEndBlocks: true,
  statementTerminators: [';'],
  supportsBracketIdentifiers: true,
  supportsBacktickIdentifiers: true
}

export const POSTGRESQL_SCRIPT_RULES: SqlScriptRules = {
  lineCommentPrefixes: ['--'],
  blockComment: { start: '/*', end: '*/' },
  supportsDollarQuotedStrings: true,
  supportsBeginEndBlocks: false,
  statementTerminators: [';'],
  supportsEscapeStrings: true,
  supportsNestedBlockComments: true,
  supportsDelimiterDirectives: false
}

export const MYSQL_SCRIPT_RULES: SqlScriptRules = {
  lineCommentPrefixes: ['--', '#'],
  blockComment: { start: '/*', end: '*/' },
  supportsDollarQuotedStrings: false,
  supportsBeginEndBlocks: true,
  statementTerminators: [';'],
  supportsBacktickIdentifiers: true,
  // MySQL's default mode treats backslashes as string escapes. Callers that
  // know the session uses NO_BACKSLASH_ESCAPES can override this to false;
  // undefined remains reserved for an explicitly unknown session mode.
  supportsBackslashEscapes: true,
  supportsDelimiterDirectives: true
}

export class SqlScriptParseError extends Error {
  readonly offset: number
  readonly line: number

  constructor(message: string, offset: number, line: number) {
    super(`${message}（第 ${line} 行）`)
    this.name = 'SqlScriptParseError'
    this.offset = offset
    this.line = line
  }
}

type ScanState = 'normal' | 'string' | 'quotedIdentifier' | 'lineComment' | 'blockComment' | 'dollarQuote'

export function splitStatements(
  sql: string,
  rules: SqlScriptRules = SQLITE_SCRIPT_RULES
): SqlScriptStatement[] {
  if (typeof sql !== 'string') {
    throw new TypeError('SQL 脚本必须是字符串')
  }
  if (rules.statementTerminators.length === 0) {
    throw new Error('SQL 脚本至少需要一个语句终止符')
  }

  const terminators = [...rules.statementTerminators].sort((a, b) => b.length - a.length)
  const linePrefixes = [...rules.lineCommentPrefixes].sort((a, b) => b.length - a.length)
  const statements: SqlScriptStatement[] = []
  let state: ScanState = 'normal'
  let quote = ''
  let dollarTag = ''
  let segmentStart = 0
  let segmentHasCode = false
  let blockStack: string[] = []
  let commentDepth = 0
  let createBlock = false
  let sawCreate = false
  // MySQL client DELIMITER directives replace the active terminator until the
  // next directive. The initial value remains the first configured terminator.
  let activeTerminator: string = rules.statementTerminators[0] as string
  // PostgreSQL E 前缀字符串：反斜杠转义下一个字符，转义后的引号不结束字符串。
  let escapeString = false
  // Offset where the currently open string, identifier, comment or dollar quote began.
  let unclosedStart = 0
  // Bracket identifiers close at the first closing bracket; no doubling escape.
  // 该状态必须属于单次调用：放在模块作用域会让上一次解析的残留值
  // 把下一次的反引号双写转义误判成结束引号。
  let bracketIdentifier = false
  let i = 0

  const atMysqlTerminator = (offset: number): boolean =>
    rules.supportsDelimiterDirectives === true && sql.startsWith(activeTerminator, offset)
  const mysqlBackslashModeUnknown = rules.supportsDelimiterDirectives === true && rules.supportsBackslashEscapes === undefined
  const assertMysqlQuoteModeKnown = (quoteOffset: number, stringStart: number): void => {
    if (!mysqlBackslashModeUnknown) return
    let slashStart = quoteOffset
    while (slashStart > stringStart && sql[slashStart - 1] === '\\') slashStart -= 1
    if ((quoteOffset - slashStart) % 2 === 1) {
      throw new SqlScriptParseError(
        'MySQL 会话 sql_mode 未确认，字符串中的反斜杠会改变引号边界；请先核实当前会话模式',
        slashStart,
        lineAt(sql, slashStart)
      )
    }
  }

  const atMysqlLineComment = (offset: number, prefix: string): boolean => {
    if (!sql.startsWith(prefix, offset)) return false
    // MySQL only recognizes `--` as a comment when the following character is
    // whitespace/control (or end of input); `--2` is arithmetic, not a comment.
    if (rules.supportsDelimiterDirectives === true && prefix === '--') {
      const following = sql[offset + prefix.length]
      return following === undefined || /\s/.test(following) || following.charCodeAt(0) <= 0x1f || following.charCodeAt(0) === 0x7f
    }
    return true
  }

  const nextCodeOffset = (offset: number): number => {
    let cursor = offset
    while (cursor < sql.length) {
      if (/\s/.test(sql[cursor] as string)) {
        cursor += 1
        continue
      }
      const linePrefix = linePrefixes.find((prefix) => atMysqlLineComment(cursor, prefix))
      if (linePrefix !== undefined) {
        cursor += linePrefix.length
        while (cursor < sql.length && sql[cursor] !== '\n' && sql[cursor] !== '\r') cursor += 1
        continue
      }
      if (sql.startsWith(rules.blockComment.start, cursor)) {
        const end = sql.indexOf(rules.blockComment.end, cursor + rules.blockComment.start.length)
        if (end < 0) return sql.length
        cursor = end + rules.blockComment.end.length
        continue
      }
      break
    }
    return cursor
  }

  const nextCodeOffsetOnSameLine = (offset: number): number => {
    let cursor = offset
    while (cursor < sql.length) {
      const ch = sql[cursor] as string
      if (ch === '\n' || ch === '\r') return cursor
      if (/[^\S\r\n]/.test(ch)) {
        cursor += 1
        continue
      }
      if (linePrefixes.some((prefix) => atMysqlLineComment(cursor, prefix))) return cursor
      if (sql.startsWith(rules.blockComment.start, cursor)) {
        const end = sql.indexOf(rules.blockComment.end, cursor + rules.blockComment.start.length)
        if (end < 0) return sql.length
        const comment = sql.slice(cursor, end + rules.blockComment.end.length)
        if (/[\r\n]/.test(comment)) return cursor
        cursor = end + rules.blockComment.end.length
        continue
      }
      break
    }
    return cursor
  }

  const matchingMysqlParenEnd = (openOffset: number): number | null => {
    if (sql[openOffset] !== '(') return null
    let depth = 0
    let cursor = openOffset

    while (cursor < sql.length) {
      const code = nextCodeOffset(cursor)
      if (code !== cursor) {
        cursor = code
        continue
      }

      const ch = sql[cursor] as string
      if (ch === "'" || ch === '"' || (ch === '`' && rules.supportsBacktickIdentifiers === true)) {
        const quote = ch
        const quoteStart = cursor
        cursor += 1
        while (cursor < sql.length) {
          const current = sql[cursor] as string
          if (rules.supportsBackslashEscapes === true && quote !== '`' && current === '\\') {
            cursor += 2
          } else if (current === quote) {
            if (quote !== '`') assertMysqlQuoteModeKnown(cursor, quoteStart + 1)
            if (sql[cursor + 1] === quote) cursor += 2
            else {
              cursor += 1
              break
            }
          } else {
            cursor += 1
          }
        }
        continue
      }

      if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0) return cursor + 1
      }
      cursor += 1
    }

    return null
  }

  const mysqlIfIsFunction = (openOffset: number): boolean => {
    const closeOffset = matchingMysqlParenEnd(openOffset)
    if (closeOffset === null) return false
    return !/^then\b/i.test(sql.slice(nextCodeOffset(closeOffset)))
  }

  const atMysqlWordTerminator = (offset: number, protectFunction = false): boolean => {
    if (!atMysqlTerminator(offset)) return false
    const first = activeTerminator[0] as string | undefined
    // A word-like delimiter may end a routine's outer END token (ENDGO), but
    // must not match inside an ordinary identifier (XGO, foo_done, fooIF).
    // Numeric literals keep the existing `1GO` client-script convention; only
    // a preceding token that starts as an identifier blocks the delimiter.
    if (first !== undefined && isWordStart(first)) {
      const before = offset > 0 ? sql[offset - 1] : undefined
      let tokenStart = offset
      while (tokenStart > 0 && isWordPart(sql[tokenStart - 1] as string)) tokenStart -= 1
      const precedingTokenStartsIdentifier = tokenStart < offset && isWordStart(sql[tokenStart] as string)
      const endPrefix = createBlock && blockStack.length > 0 &&
        sql.slice(Math.max(0, offset - 3), offset).toLowerCase() === 'end' &&
        (offset < 4 || !isWordPart(sql[offset - 4] as string))
      if (before !== undefined && precedingTokenStartsIdentifier && !endPrefix) return false
    }
    // Function protection only looks through same-line trivia, so a delimiter
    // cannot mistake a parenthesis starting the next line's statement for a call.
    const following = sql[offset + activeTerminator.length]
    if (protectFunction && first !== undefined && isWordStart(first) &&
        sql[nextCodeOffsetOnSameLine(offset + activeTerminator.length)] === '(') return false
    return first === undefined || !isWordPart(first) || following === undefined || !isWordPart(following)
  }

  const pushSegment = (end: number): void => {
    if (!segmentHasCode) return
    const raw = sql.slice(segmentStart, end)
    const trimmed = raw.trim()
    if (trimmed.length === 0) return
    const leading = raw.search(/\S/)
    const startOffset = segmentStart + Math.max(leading, 0)
    const endOffset = startOffset + trimmed.length
    statements.push({
      index: statements.length,
      sql: trimmed,
      startOffset,
      endOffset,
      startLine: lineAt(sql, startOffset),
      endLine: lineAt(sql, Math.max(startOffset, endOffset - 1))
    })
  }

  const resetSegment = (nextStart: number): void => {
    segmentStart = nextStart
    segmentHasCode = false
    blockStack = []
    commentDepth = 0
    escapeString = false
    createBlock = false
    sawCreate = false
  }

  while (i < sql.length) {
    const ch = sql[i] as string
    const next = i + 1 < sql.length ? (sql[i + 1] as string) : ''

    if (state === 'lineComment') {
      if (ch === '\n' || ch === '\r') state = 'normal'
      i += 1
      continue
    }

    if (state === 'blockComment') {
      if (rules.supportsNestedBlockComments && sql.startsWith(rules.blockComment.start, i)) {
        commentDepth += 1
        i += rules.blockComment.start.length
      } else if (sql.startsWith(rules.blockComment.end, i)) {
        commentDepth -= 1
        if (commentDepth <= 0) {
          state = 'normal'
          commentDepth = 0
        }
        i += rules.blockComment.end.length
      } else {
        i += 1
      }
      continue
    }

    if (state === 'string' || state === 'quotedIdentifier') {
      segmentHasCode = true
      if ((escapeString || (rules.supportsBackslashEscapes === true && (state === 'string' || (state === 'quotedIdentifier' && quote === '"')))) && ch === '\\') {
        i += 2
      } else if (ch === quote) {
        if (quote !== '`') assertMysqlQuoteModeKnown(i, unclosedStart + 1)
        // Backticks and double quotes escape by doubling; brackets do not.
        if (!bracketIdentifier && next === quote) {
          i += 2
        } else {
          state = 'normal'
          quote = ''
          escapeString = false
          bracketIdentifier = false
          i += 1
        }
      } else {
        i += 1
      }
      continue
    }

    if (state === 'dollarQuote') {
      if (sql.startsWith(dollarTag, i)) {
        state = 'normal'
        i += dollarTag.length
      } else {
        i += 1
      }
      continue
    }

    if (rules.supportsDelimiterDirectives === true && state === 'normal' && (i === 0 || sql[i - 1] === '\n' || sql[i - 1] === '\r')) {
      let cursor = i
      while (cursor < sql.length && (sql[cursor] === ' ' || sql[cursor] === '\t')) cursor += 1
      const directive = sql.slice(cursor).match(/^delimiter(?:[ \t]+)([^ \t\r\n]+)/i)
      if (directive) {
        const lineEnd = (() => {
          const newline = sql.slice(cursor).search(/[\r\n]/)
          return newline < 0 ? sql.length : cursor + newline
        })()
        const delimiter = directive[1]!
        if (delimiter.startsWith('--') || delimiter.startsWith('#') || delimiter.includes('/*') || delimiter.includes('*/')) {
          throw new SqlScriptParseError('DELIMITER 指令的终止符无效', cursor, lineAt(sql, cursor))
        }
        if (segmentHasCode) pushSegment(i)
        activeTerminator = delimiter
        resetSegment(lineEnd)
        i = lineEnd
        continue
      }
    }

    const linePrefix = linePrefixes.find((prefix) => atMysqlLineComment(i, prefix))
    if (linePrefix !== undefined) {
      unclosedStart = i
      state = 'lineComment'
      i += linePrefix.length
      continue
    }
    if (sql.startsWith(rules.blockComment.start, i)) {
      unclosedStart = i
      state = 'blockComment'
      commentDepth = 1
      i += rules.blockComment.start.length
      continue
    }

    // PostgreSQL E-prefixed string: backslash escapes the next char; plain identifier E is unaffected.
    if (
      rules.supportsEscapeStrings === true &&
      (ch === 'e' || ch === 'E') &&
      next === "'" &&
      (i === 0 || !isWordPart(sql[i - 1] as string))
    ) {
      state = 'string'
      quote = "'"
      escapeString = true
      unclosedStart = i
      segmentHasCode = true
      i += 2
      continue
    }

    if (ch === "'" || ch === '"') {
      state = ch === "'" ? 'string' : 'quotedIdentifier'
      quote = ch
      unclosedStart = i
      escapeString = false
      bracketIdentifier = false
      segmentHasCode = true
      i += 1
      continue
    }

    // SQLite backtick and bracket identifiers: inner semicolons are not boundaries.
    if (ch.charCodeAt(0) === 96 && rules.supportsBacktickIdentifiers === true) {
      state = 'quotedIdentifier'
      quote = String.fromCharCode(96)
      unclosedStart = i
      escapeString = false
      segmentHasCode = true
      i += 1
      continue
    }
    if (ch === '[' && rules.supportsBracketIdentifiers === true) {
      state = 'quotedIdentifier'
      quote = ']'
      bracketIdentifier = true
      unclosedStart = i
      escapeString = false
      segmentHasCode = true
      i += 1
      continue
    }

    if (rules.supportsDollarQuotedStrings && ch === '$') {
      const tag = readDollarTag(sql, i)
      if (tag !== null) {
        unclosedStart = i
        state = 'dollarQuote'
        dollarTag = tag
        segmentHasCode = true
        i += tag.length
        continue
      }
    }

    if (isWordStart(ch) && !(blockStack.length === 0 && atMysqlWordTerminator(i, true))) {
      const wordStart = i
      i += 1
      while (i < sql.length && isWordPart(sql[i] as string) && !atMysqlWordTerminator(i, true)) i += 1
      const word = sql.slice(wordStart, i).toLowerCase()
      segmentHasCode = true

      if (rules.supportsBeginEndBlocks) {
        if (word === 'create') sawCreate = true
        else if (sawCreate && ['trigger', 'procedure', 'function', 'event'].includes(word)) createBlock = true
        // CASE opens its own END; counting it as a block end would close the
        // routine body early and split on the next inner terminator.
        else if (createBlock && word === 'case') blockStack.push('case')
        else if (createBlock && word === 'begin') blockStack.push('begin')
        else if (createBlock && ['if', 'loop', 'while', 'repeat'].includes(word)) {
          const nextCode = nextCodeOffset(i)
          if (word !== 'if' || sql[nextCode] !== '(' || !mysqlIfIsFunction(nextCode)) blockStack.push(word)
        }
        else if (createBlock && word === 'end') {
          const suffix = sql.slice(i).match(/^(\s*)(if|loop|while|repeat|case)\b/i)
          const suffixWord = suffix?.[2]?.toLowerCase()
          const top = blockStack.at(-1)
          const attachedWordDelimiter = activeTerminator.length > 0 &&
            isWordStart(activeTerminator[0] as string)
          // Consume a word-like delimiter attached directly to the routine's
          // outer END while the END exception is still visible. Doing this here
          // avoids losing ENDGO/END_done/ENDIF after popping the outer block.
          // A non-word delimiter such as `;`, `//` or `$$` must stay on the
          // normal block path; otherwise an inner BEGIN would terminate the
          // whole routine at its own END.
          if (blockStack.length === 1 && top === 'begin' && attachedWordDelimiter && atMysqlWordTerminator(i)) {
            blockStack.pop()
            pushSegment(i)
            resetSegment(i + activeTerminator.length)
            i += activeTerminator.length
            continue
          }
          // An unmatched suffix can itself be the delimiter following the outer END.
          const suffixStartsTerminator = suffix !== null && atMysqlWordTerminator(i + suffix[1]!.length)
          if (blockStack.length === 1 && top === 'begin' && attachedWordDelimiter &&
              suffix !== null && suffixStartsTerminator) {
            const delimiterStart = i + suffix[1]!.length
            blockStack.pop()
            pushSegment(delimiterStart)
            resetSegment(delimiterStart + activeTerminator.length)
            i = delimiterStart + activeTerminator.length
            continue
          }
          if (suffixWord !== undefined && (top === suffixWord || !suffixStartsTerminator)) {
            if (top === suffixWord) blockStack.pop()
            // Consume END IF / END LOOP / END WHILE / END REPEAT / END CASE as one
            // closing token; otherwise the suffix would be mistaken for a new IF
            // or loop block on the next scan iteration.
            i += suffix![0].length
          } else if (top === 'begin' || top === 'case') {
            blockStack.pop()
          }
        }
      }
      continue
    }

    const terminator = rules.supportsDelimiterDirectives === true
      ? activeTerminator
      : terminators.find((candidate) => sql.startsWith(candidate, i))
    if (terminator !== undefined && (rules.supportsDelimiterDirectives !== true || atMysqlWordTerminator(i)) && blockStack.length === 0) {
      pushSegment(i)
      resetSegment(i + terminator.length)
      i += terminator.length
      continue
    }

    if (!/\s/.test(ch)) segmentHasCode = true
    i += 1
  }

  if (state === 'string' || state === 'quotedIdentifier') {
    const offset = Math.min(unclosedStart, sql.length)
    throw new SqlScriptParseError('SQL 脚本中存在未闭合的字符串或引用标识符', offset, lineAt(sql, offset))
  }
  if (state === 'blockComment') {
    const offset = Math.min(unclosedStart, sql.length)
    throw new SqlScriptParseError('SQL 脚本中存在未闭合的块注释', offset, lineAt(sql, offset))
  }
  if (state === 'dollarQuote') {
    const offset = Math.min(unclosedStart, sql.length)
    throw new SqlScriptParseError(`SQL 脚本中存在未闭合的 dollar quote ${dollarTag}`, offset, lineAt(sql, offset))
  }
  if (rules.supportsBeginEndBlocks && createBlock && blockStack.length > 0) {
    throw new SqlScriptParseError('SQL 脚本中存在未闭合的例程块', Math.min(segmentStart, sql.length), lineAt(sql, Math.min(segmentStart, sql.length)))
  }

  pushSegment(sql.length)
  return statements
}

function lineAt(sql: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < sql.length; i += 1) {
    if (sql[i] === '\r') {
      if (sql[i + 1] === '\n') i += 1
      line += 1
    } else if (sql[i] === '\n') {
      line += 1
    }
  }
  return line
}

function isWordStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch)
}

function isWordPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch)
}

function readDollarTag(sql: string, offset: number): string | null {
  if (sql[offset] !== '$') return null
  if (sql[offset + 1] === '$') return '$$'
  let i = offset + 1
  if (!/[A-Za-z_]/.test(sql[i] ?? '')) return null
  i += 1
  while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i] as string)) i += 1
  if (sql[i] !== '$') return null
  return sql.slice(offset, i + 1)
}
