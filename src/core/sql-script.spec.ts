import { describe, expect, test } from 'vitest'

import {
  POSTGRESQL_SCRIPT_RULES,
  MYSQL_SCRIPT_RULES,
  SQLITE_SCRIPT_RULES,
  SqlScriptParseError,
  splitStatements
} from './sql-script'

describe('SQL 脚本切分', () => {
  test('按分号切成独立语句，并给出每条的源位置', () => {
    const script = 'SELECT 1;\nSELECT 2;'
    const statements = splitStatements(script)
    expect(statements.map((item) => item.sql)).toEqual(['SELECT 1', 'SELECT 2'])
    expect(statements.map((item) => item.index)).toEqual([0, 1])
    expect(statements[0]?.startLine).toBe(1)
    expect(statements[1]?.startLine).toBe(2)
    // 偏移必须能切回原文，否则错误行号会指到别处。
    for (const item of statements) {
      expect(script.slice(item.startOffset, item.endOffset)).toBe(item.sql)
    }
  })

  test('末尾没有分号时最后一条仍然保留，空脚本返回空数组', () => {
    expect(splitStatements('SELECT 1').map((item) => item.sql)).toEqual(['SELECT 1'])
    expect(splitStatements('')).toEqual([])
    expect(splitStatements('   \n  ;;;  \n').map((item) => item.sql)).toEqual([])
  })

  test('字符串内的分号不是语句边界', () => {
    const statements = splitStatements("SELECT 'a;b' AS x; SELECT 2;")
    expect(statements.map((item) => item.sql)).toEqual(["SELECT 'a;b' AS x", 'SELECT 2'])
  })

  test('行注释与块注释内的分号不是语句边界', () => {
    const lineComment = splitStatements('SELECT 1 -- ; 注释里的分号\n; SELECT 2;')
    expect(lineComment.map((item) => item.sql)).toEqual(['SELECT 1 -- ; 注释里的分号', 'SELECT 2'])

    const blockComment = splitStatements('SELECT /* ; */ 1; SELECT 2;')
    expect(blockComment.map((item) => item.sql)).toEqual(['SELECT /* ; */ 1', 'SELECT 2'])
  })

  test('双写引号是转义而不是字符串结束', () => {
    const statements = splitStatements("SELECT 'it''s;ok' AS x; SELECT 2;")
    expect(statements.map((item) => item.sql)).toEqual(["SELECT 'it''s;ok' AS x", 'SELECT 2'])
  })

  test('SQLite 的反引号与方括号标识符内的分号不是边界', () => {
    const backtick = splitStatements('SELECT `a;b` FROM t; SELECT 2;')
    expect(backtick.map((item) => item.sql)).toEqual(['SELECT `a;b` FROM t', 'SELECT 2'])
    const bracket = splitStatements('SELECT [a;b] FROM t; SELECT 2;')
    expect(bracket.map((item) => item.sql)).toEqual(['SELECT [a;b] FROM t', 'SELECT 2'])
  })

  test('方言开关生效：方括号只在 SQLite 规则下是标识符', () => {
    // PostgreSQL 不认方括号，其中的分号应视为语句边界。
    const pg = splitStatements('SELECT [a;b] FROM t', POSTGRESQL_SCRIPT_RULES)
    expect(pg.length).toBe(2)
    const sqlite = splitStatements('SELECT [a;b] FROM t', SQLITE_SCRIPT_RULES)
    expect(sqlite.length).toBe(1)
  })

  test('PostgreSQL dollar quote 内的分号不是边界', () => {
    const statements = splitStatements('SELECT $$a;b$$; SELECT 2;', POSTGRESQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual(['SELECT $$a;b$$', 'SELECT 2'])
    const tagged = splitStatements('SELECT $tag$a;b$tag$; SELECT 2;', POSTGRESQL_SCRIPT_RULES)
    expect(tagged.map((item) => item.sql)).toEqual(['SELECT $tag$a;b$tag$', 'SELECT 2'])
  })

  test('PostgreSQL 嵌套块注释按层关闭', () => {
    const statements = splitStatements('SELECT /* a /* b */ ; */ 1; SELECT 2;', POSTGRESQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual(['SELECT /* a /* b */ ; */ 1', 'SELECT 2'])
  })

  test('PostgreSQL E 字符串里的反斜杠转义引号不结束字符串', () => {
    const statements = splitStatements("SELECT E'a\\';b' ; SELECT 2;", POSTGRESQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual(["SELECT E'a\\';b'", 'SELECT 2'])
  })

  test('MySQL DELIMITER 指令切分存储过程，并忽略反引号与 # 注释中的分号', () => {
    const script = [
      'DELIMITER //',
      'CREATE PROCEDURE p() BEGIN',
      '  SELECT `a;b`; # inner ; comment',
      'END//',
      'DELIMITER ;',
      'SELECT 2;'
    ].join('\n')
    const statements = splitStatements(script, MYSQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual([
      'CREATE PROCEDURE p() BEGIN\n  SELECT `a;b`; # inner ; comment\nEND',
      'SELECT 2'
    ])
  })

  test('MySQL DELIMITER 指令必须位于行首且终止符不能伪装为注释', () => {
    expect(splitStatements('SELECT 1; delimiter //\nSELECT 2;', MYSQL_SCRIPT_RULES).map((item) => item.sql))
      .toEqual(['SELECT 1', 'delimiter //\nSELECT 2'])
    expect(() => splitStatements('DELIMITER #\nSELECT 1#', MYSQL_SCRIPT_RULES)).toThrow(SqlScriptParseError)
  })

  test('SQLite 触发器 BEGIN...END 内的分号不拆分语句', () => {
    const script = 'CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET x = 1; END; SELECT 2;'
    const statements = splitStatements(script)
    expect(statements.length).toBe(2)
    expect(statements[0]?.sql).toContain('BEGIN')
    expect(statements[1]?.sql).toBe('SELECT 2')
  })

  test('MySQL DELIMITER 与例程块保持完整，并识别反引号标识符', () => {
    const statements = splitStatements([
      'DELIMITER $$',
      'CREATE PROCEDURE p() BEGIN',
      '  SELECT `a;b`;',
      'END$$',
      'DELIMITER ;',
      'SELECT 2;'
    ].join('\n'), MYSQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual([
      'CREATE PROCEDURE p() BEGIN\n  SELECT `a;b`;\nEND',
      'SELECT 2'
    ])
  })

  test('MySQL 默认字符串中的反斜杠转义不会结束字符串', () => {
    const mysqlRules = { ...MYSQL_SCRIPT_RULES, supportsBackslashEscapes: true }
    const statements = splitStatements("SELECT 'it\\'s;ok'; SELECT 2;", mysqlRules)
    expect(statements.map((item) => item.sql)).toEqual(["SELECT 'it\\'s;ok'", 'SELECT 2'])
  })

  test('MySQL 的 --2 不是行注释', () => {
    const statements = splitStatements('SELECT 1--2; SELECT 3;', MYSQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual(['SELECT 1--2', 'SELECT 3'])
  })

  test('MySQL 默认双引号字符串中的反斜杠转义不会结束字符串', () => {
    const escapedDoubleQuote = String.fromCharCode(92) + '"'
    const first = `SELECT "a${escapedDoubleQuote};b"`
    const statements = splitStatements(`${first}; SELECT 2;`, {
      ...MYSQL_SCRIPT_RULES,
      supportsBackslashEscapes: true
    })
    expect(statements.map((item) => item.sql)).toEqual([first, 'SELECT 2'])
  })

  test('MySQL 无反斜杠转义模式下反斜杠不转义引号', () => {
    const first = `SELECT 'a${String.fromCharCode(92)}'`
    const statements = splitStatements(`${first}; SELECT 2;`, {
      ...MYSQL_SCRIPT_RULES,
      supportsBackslashEscapes: false
    })
    expect(statements.map((item) => item.sql)).toEqual([first, 'SELECT 2'])
  })

  test('MySQL 未确认 sql_mode 时拒绝有歧义的反斜杠引号边界', () => {
    const slash = String.fromCharCode(92)
    const first = `SELECT 'a${slash}';b'`
    const script = `${first}; SELECT 2;`
    expect(splitStatements(script, {
      ...MYSQL_SCRIPT_RULES,
      supportsBackslashEscapes: true
    }).map((item) => item.sql)).toEqual([first, 'SELECT 2'])
    expect(() => splitStatements(script, MYSQL_SCRIPT_RULES)).toThrow(/sql_mode 未确认/)
  })

  test('CR-only 换行也递增源行号', () => {
    const script = 'SELECT 1;\rSELECT 2;'
    const statements = splitStatements(script)
    expect(statements.map((item) => item.startLine)).toEqual([1, 2])
  })

  test('MySQL 例程内的 IF() 函数不会被当成控制块', () => {
    const statements = splitStatements([
      'DELIMITER //',
      'CREATE PROCEDURE p() BEGIN',
      '  SELECT IF(1 = 1, 1, 0);',
      'END//',
      'DELIMITER ;',
      'SELECT 2;'
    ].join('\n'), MYSQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual([
      'CREATE PROCEDURE p() BEGIN\n  SELECT IF(1 = 1, 1, 0);\nEND',
      'SELECT 2'
    ])
  })

  test('MySQL 括号条件的裸 IF 仍作为例程控制块', () => {
    const statements = splitStatements([
      'CREATE PROCEDURE p()',
      'IF (1) THEN',
      '  SELECT 1;',
      'END IF;',
      'SELECT 2;'
    ].join('\n'), MYSQL_SCRIPT_RULES)

    expect(statements.map((item) => item.sql)).toEqual([
      'CREATE PROCEDURE p()\nIF (1) THEN\n  SELECT 1;\nEND IF',
      'SELECT 2'
    ])
  })

  test('MySQL 字母分隔符不会截断函数调用', () => {
    const statements = splitStatements([
      'DELIMITER IF',
      'SELECT IF(1 = 1, 1, 0);',
      'IF',
      'DELIMITER ;',
      'SELECT 2;'
    ].join('\n'), MYSQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual(['SELECT IF(1 = 1, 1, 0);', 'SELECT 2'])
  })

  test('MySQL 字符串分隔符后跟括号查询仍独立切分', () => {
    const statements = splitStatements([
      'DELIMITER $$',
      'SELECT 1$$',
      '-- 下一条查询以括号开始',
      '(SELECT 2)$$',
      'DELIMITER ;',
      'SELECT 3;'
    ].join('\n'), MYSQL_SCRIPT_RULES)

    expect(statements.map((item) => item.sql)).toEqual([
      'SELECT 1',
      '-- 下一条查询以括号开始\n(SELECT 2)',
      'SELECT 3'
    ])
  })

  test('MySQL 字母分隔符 IF 不跨行误认下一条括号查询为函数', () => {
    const statements = splitStatements([
      'DELIMITER IF',
      'SELECT 1',
      'IF',
      '(SELECT 2)IF',
      'DELIMITER ;',
      'SELECT 3;'
    ].join('\n'), MYSQL_SCRIPT_RULES)

    expect(statements.map((item) => item.sql)).toEqual(['SELECT 1', '(SELECT 2)', 'SELECT 3'])
  })

  test.each(['GO', '_done', 'IF'])('MySQL 识别独立及紧跟 END 的分隔符 %s', (delimiter) => {
    const query = `SELECT '${delimiter}', \`${delimiter}\` /* ${delimiter} */ # ${delimiter}`
    const routine = 'CREATE PROCEDURE p() BEGIN\n  IF 1 THEN SELECT 1; END IF;\nEND'
    const script = [
      `DELIMITER ${delimiter}`,
      query,
      delimiter,
      routine + delimiter,
      'DELIMITER ;',
      'SELECT 2;'
    ].join('\n')
    const statements = splitStatements(script, MYSQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual([query, routine, 'SELECT 2'])
    expect(statements[1]?.endOffset).toBe(script.indexOf(routine) + routine.length)
  })

  test('MySQL 字母分隔符不截断更长的标识符', () => {
    const statements = splitStatements([
      'DELIMITER GO',
      'SELECT GOTO;',
      'SELECT 1GO',
      'DELIMITER ;',
      'SELECT 2;'
    ].join('\n'), MYSQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual(['SELECT GOTO;\nSELECT 1', 'SELECT 2'])
  })

  test.each([
    ['GO', 'XGO'],
    ['_done', 'foo_done'],
    ['IF', 'fooIF']
  ])('MySQL 字母分隔符不在普通标识符后缀内截断：%s', (delimiter, identifier) => {
    const statements = splitStatements([
      `DELIMITER ${delimiter}`,
      `SELECT ${identifier}`,
      delimiter,
      'DELIMITER ;',
      'SELECT 2;'
    ].join('\n'), MYSQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toEqual([`SELECT ${identifier}`, 'SELECT 2'])
  })

  test('MySQL 嵌套 BEGIN 的内层 END 不消费普通分号', () => {
    const statements = splitStatements([
      'CREATE PROCEDURE p() BEGIN',
      '  BEGIN',
      '    SELECT 1;',
      '  END;',
      '  SELECT 2;',
      'END;',
      'SELECT 3;'
    ].join('\n'), MYSQL_SCRIPT_RULES)

    expect(statements.map((item) => item.sql)).toEqual([
      'CREATE PROCEDURE p() BEGIN\n  BEGIN\n    SELECT 1;\n  END;\n  SELECT 2;\nEND',
      'SELECT 3'
    ])
  })

  test('MySQL 字母分隔符可消费带空格的例程外层 END 后缀', () => {
    const statements = splitStatements([
      'DELIMITER IF',
      'CREATE PROCEDURE p() BEGIN',
      '  IF 1 THEN SELECT 1; END IF;',
      'END IF',
      'DELIMITER ;',
      'SELECT 2;'
    ].join('\n'), MYSQL_SCRIPT_RULES)

    expect(statements.map((item) => item.sql)).toEqual([
      'CREATE PROCEDURE p() BEGIN\n  IF 1 THEN SELECT 1; END IF;\nEND',
      'SELECT 2'
    ])
  })

  test('MySQL IF、LOOP、WHILE、REPEAT 与 CASE 块不会被内部终止符误切', () => {
    const statements = splitStatements([
      'DELIMITER //',
      'CREATE PROCEDURE p() BEGIN',
      '  IF 1 THEN SELECT 1; ELSE SELECT 2; END IF;',
      '  LOOP',
      '    SELECT 3;',
      '    LEAVE loop_label;',
      '  END LOOP;',
      '  WHILE 0 DO SELECT 4; END WHILE;',
      '  REPEAT SELECT 5; UNTIL 1 END REPEAT;',
      '  CASE 1 WHEN 1 THEN SELECT 6; ELSE SELECT 7; END CASE;',
      'END//',
      'DELIMITER ;',
      'SELECT 8;'
    ].join('\n'), MYSQL_SCRIPT_RULES)
    expect(statements.map((item) => item.sql)).toHaveLength(2)
    expect(statements[0]?.sql).toContain('END CASE;')
    expect(statements[1]?.sql).toBe('SELECT 8')
  })

  test('无终止符或未闭合例程块时拒绝而不误切', () => {
    expect(() => splitStatements('DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1;', MYSQL_SCRIPT_RULES)).toThrow(SqlScriptParseError)
    expect(() => splitStatements('DELIMITER //\nCREATE PROCEDURE p() BEGIN IF 1 THEN SELECT 1; END//', MYSQL_SCRIPT_RULES)).toThrow(SqlScriptParseError)
  })

  test('未闭合的块注释与 dollar quote 抛出带行号的解析错误', () => {
    expect(() => splitStatements('SELECT 1 /* 未闭合')).toThrow(SqlScriptParseError)
    expect(() => splitStatements('SELECT 1 /* 未闭合')).toThrow(/未闭合的块注释/)
    expect(() => splitStatements('SELECT $$未闭合', POSTGRESQL_SCRIPT_RULES)).toThrow(/未闭合的 dollar quote/)
    // 行号必须指向真正出问题的那一行，而不是首行。
    expect(() => splitStatements('SELECT 1;\nSELECT 2 /* 未闭合')).toThrow(/第 2 行/)
  })

  test('非法入参在解析前就被拒绝', () => {
    expect(() => splitStatements(123 as unknown as string)).toThrow(TypeError)
    expect(() => splitStatements('SELECT 1', { ...SQLITE_SCRIPT_RULES, statementTerminators: [] })).toThrow(
      /至少需要一个语句终止符/
    )
  })

  // 解析状态属于单次调用。若上一次解析在中途留下标识符状态，下一次会把
  // 正常的双写转义当成结束引号，把一条语句错切成两条。
  test('一次解析留下的标识符状态不会污染下一次解析', () => {
    // 未闭合的方括号标识符会抛错，此时解析器内部状态必须随调用一起结束。
    expect(() => splitStatements('SELECT [a;b')).toThrow(SqlScriptParseError)
    const statements = splitStatements('SELECT `a``;b` FROM t; SELECT 2;')
    expect(statements.map((item) => item.sql)).toEqual(['SELECT `a``;b` FROM t', 'SELECT 2'])
  })
})
