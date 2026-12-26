'use strict';

// เชื่อมต่อ MySQL แบบ connection pool (ใช้ร่วมกันทั้งแอป)
// ค่าต่าง ๆ อ่านจากไฟล์ .env ซึ่ง server.js โหลดด้วย dotenv ไว้แล้ว
const mysql = require('mysql2/promise');

const required = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) {
  throw new Error(`ไฟล์ .env ยังขาดค่า: ${missing.join(', ')}`);
}

module.exports = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  charset: 'utf8mb4',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});
