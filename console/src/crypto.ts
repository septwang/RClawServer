/**
 * ============================================================
 * crypto.ts - 密码生成
 * ============================================================
 *
 * 说明：本服务**不对任何数据做加解密**，原因：
 *
 *   数据库里唯一算得上敏感的字段是 users.password_hash，
 *   它用 bcrypt 单向哈希（见 auth.ts 的 hashPassword），不需要可逆加密。
 *
 *   而百炼 API Key 的真身是 <项目根>/.env 里的 DASHSCOPE_API_KEY，
 *   数据库**不保存副本**（见 routes/company.ts 与 instanceEnv.ts），
 *   所以也就没有"加密存储凭据"这回事了。
 *
 *   早先版本确实用 AES-256-GCM 加密过一份副本，并因此需要 CREDENTIAL_KEY。
 *   既然副本已移除，那套机制连同 CREDENTIAL_KEY 一起删掉了 —— 少一个密钥、
 *   少一种"密钥丢失导致数据不可解密"的故障模式。
 */

import crypto from 'crypto';

/** 生成一个随机密码（超管给公司建管理员时，不填密码就用它） */
export function generatePassword(length = 16): string {
  // 去掉容易混淆的 0/O/1/l/I
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}
