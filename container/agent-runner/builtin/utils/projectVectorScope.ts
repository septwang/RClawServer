/**
 * 文档/摘要/图片向量表的 Project 作用域。
 *
 * 旧表没有 project_id 列，直接在读取/写入时懒补一列，旧记录默认 ''（私有 media）。
 * project_id 同时参与 mergeInsert 的 key，避免不同项目（或项目 vs 私有）
 * 的同名文件互相覆盖。
 */

export async function ensureProjectIdColumn(table: any): Promise<void> {
  const schema = await table.schema();
  const names = new Set((schema.fields || []).map((f: any) => f.name));
  if (!names.has('project_id')) {
    // 用 SQL 默认值给已有记录补空串；它们都是旧私有文件。
    await table.addColumns([{ name: 'project_id', valueSql: "''" }]);
  }
}

export function escapeSqlLiteral(value: string): string {
  return String(value ?? '').replace(/'/g, "''");
}

/** 一个 project 作用域（空串 = 旧的私有 media）。 */
export function projectScopeClause(projectId?: string): string {
  return `project_id = '${escapeSqlLiteral(projectId || '')}'`;
}
