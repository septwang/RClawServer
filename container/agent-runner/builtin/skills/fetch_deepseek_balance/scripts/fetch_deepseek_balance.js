#!/usr/bin/env node

/**
 * 查询 DeepSeek API 余额
 * 用法：node fetch_deepseek_balance.js -<api_key>
 * 
 * 示例：node fetch_deepseek_balance.js -sk-xxx
 */

function parseArgs() {
    const args = process.argv.slice(2);
    let apiKey = '';
    
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg.startsWith('-') && !arg.startsWith('--')) {
        apiKey = arg.substring(1);
        break;
      }
    }
    
    return { apiKey };
  }
  
  async function main() {
    const { apiKey } = parseArgs();
    
    if (!apiKey) {
      console.log('❌ 请提供 API Key: -sk-xxx');
      process.exit(1);
    }
    
    try {
      const response = await fetch('https://api.deepseek.com/user/balance', {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        }
      });
      
      if (!response.ok) {
        console.log(`❌ 查询失败: HTTP ${response.status}`);
        if (response.status === 401) {
          console.log('   API Key 无效或已过期');
        }
        process.exit(1);
      }
      
      const data = await response.json();
      
      console.log('💰 DeepSeek API 余额');
      console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
      console.log(`✅ API 可用: ${data.is_available ? '是' : '否'}`);
      
      if (data.balance_infos && data.balance_infos.length > 0) {
        for (const info of data.balance_infos) {
          console.log(`\n💱 货币: ${info.currency}`);
          console.log(`💰 总余额: ${info.total_balance}`);
          if (info.granted_balance !== '0.00') {
            console.log(`🎁 赠金: ${info.granted_balance}`);
          }
          if (info.topped_up_balance !== '0.00') {
            console.log(`💳 充值: ${info.topped_up_balance}`);
          }
        }
      }
      
    } catch (err) {
      console.log(`❌ 请求失败: ${err.message}`);
      process.exit(1);
    }
  }
  
  main();