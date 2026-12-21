// ============================================================================
// accountLock.ts - 账户级锁定中间件
// ============================================================================
// 职责：防止针对特定账户的暴力破解
// 
// 什么是账户级锁定？
//   - IP限流：限制同一个IP的请求次数（攻击者可以换IP绕过）
//   - 账户级锁定：限制同一个账户的失败次数（换IP没用，账户直接锁）
// 
// 工作原理：
//   1. 每个邮箱独立记录失败次数
//   2. 失败5次后，锁定该账户5分钟
//   3. 锁定期间任何登录请求都返回"账户已锁定"
//   4. 登录成功后自动清除失败记录
//   5. 每小时自动清理过期的锁定记录，防止内存泄漏
// ============================================================================

// ============================================================================
// 数据结构
// ============================================================================
// Map<邮箱, { count: 失败次数, lockUntil: 锁定到期时间戳(毫秒) }>
// 示例：Map { "admin@test.com" => { count: 5, lockUntil: 1734567890000 } }
// ============================================================================
const attempts = new Map<string, { count: number; lockUntil: number }>();

// ============================================================================
// 配置常量（可根据需要调整）
// ============================================================================
const MAX_ATTEMPTS = 5;              // 最大失败次数，超过后锁定账户
const LOCK_TIME = 5 * 60 * 1000;    // 锁定时间：5分钟（单位：毫秒）
const CLEANUP_INTERVAL = 60 * 60 * 1000; // 清理间隔：1小时

// ============================================================================
// 定时清理过期记录
// ============================================================================
// 为什么要清理？
//   - 防止 attempts Map 无限增长，导致内存泄漏
//   - 已过期的锁定记录没有保留价值
// ============================================================================
setInterval(() => {
    const now = Date.now();
    for (const [email, data] of attempts.entries()) {
        // 如果锁定时间已经过了当前时间，说明已过期，可以删除
        if (data.lockUntil < now) {
            attempts.delete(email);
        }
    }
}, CLEANUP_INTERVAL);

// ============================================================================
// 检查账户是否被锁定
// ============================================================================
// 参数：email - 用户邮箱
// 返回：
//   - { locked: true, remainingSeconds: 剩余锁定秒数 } 表示被锁定
//   - { locked: false } 表示未被锁定
// ============================================================================
export function isAccountLocked(email: string): { locked: boolean; remainingSeconds?: number } {
    const record = attempts.get(email);
    
    // 该邮箱没有失败记录，未被锁定
    if (!record) {
        return { locked: false };
    }
    
    const now = Date.now();
    
    // 如果锁定时间还没到，账户仍被锁定
    if (record.lockUntil > now) {
        const remainingSeconds = Math.ceil((record.lockUntil - now) / 1000);
        return { locked: true, remainingSeconds };
    }
    
    // 锁定时间已过，账户已解锁
    return { locked: false };
}

// ============================================================================
// 记录登录失败
// ============================================================================
// 参数：email - 用户邮箱
// 返回：
//   - { locked: true, remainingSeconds: 剩余锁定秒数 } 表示本次失败导致账户被锁定
//   - { locked: false } 表示记录成功，但未达到锁定阈值
// ============================================================================
export function recordFailedAttempt(email: string): { locked: boolean; remainingSeconds?: number } {
    const now = Date.now();
    const record = attempts.get(email);
    
    // 如果账户正在锁定中，直接返回锁定状态（不再累加）
    if (record && record.lockUntil > now) {
        const remainingSeconds = Math.ceil((record.lockUntil - now) / 1000);
        return { locked: true, remainingSeconds };
    }
    
    // 累加失败次数
    const newCount = (record?.count || 0) + 1;
    
    // 检查是否达到锁定阈值
    if (newCount >= MAX_ATTEMPTS) {
        // 达到阈值，锁定账户
        attempts.set(email, { 
            count: newCount, 
            lockUntil: now + LOCK_TIME 
        });
        return { locked: true, remainingSeconds: LOCK_TIME / 1000 };
    }
    
    // 未达到阈值，只记录失败次数（不锁定）
    attempts.set(email, { 
        count: newCount, 
        lockUntil: 0 
    });
    return { locked: false };
}

// ============================================================================
// 清除失败记录（登录成功后调用）
// ============================================================================
// 参数：email - 用户邮箱
// 
// 为什么要清除？
//   - 用户成功登录说明身份已验证
//   - 之前的失败记录不再有意义
//   - 下次登录重新开始计数
// ============================================================================
export function clearFailedAttempts(email: string): void {
    attempts.delete(email);
}
