-- POS Flutter Database Schema
-- Run this script once to set up the database

CREATE DATABASE IF NOT EXISTS pos_dbs;
USE pos_dbs;

CREATE TABLE IF NOT EXISTS users (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  business_id   CHAR(3)      NOT NULL UNIQUE,
  company_name  VARCHAR(150) NOT NULL,
  username      VARCHAR(100) NOT NULL UNIQUE,
  email         VARCHAR(150) NOT NULL UNIQUE,
  phone         VARCHAR(20)  NOT NULL UNIQUE,
  password      VARCHAR(255) NOT NULL,
  industry      VARCHAR(100) NOT NULL,
  role          ENUM('Admin','Staff') NOT NULL DEFAULT 'Admin',
  created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
