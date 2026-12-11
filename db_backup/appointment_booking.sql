-- MariaDB dump 10.19  Distrib 10.4.32-MariaDB, for Win64 (AMD64)
--
-- Host: localhost    Database: appointment_booking
-- ------------------------------------------------------
-- Server version	10.4.32-MariaDB

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!40101 SET NAMES utf8mb4 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;

--
-- Current Database: `appointment_booking`
--

CREATE DATABASE /*!32312 IF NOT EXISTS*/ `appointment_booking` /*!40100 DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci */;

USE `appointment_booking`;

--
-- Table structure for table `appointments`
--

DROP TABLE IF EXISTS `appointments`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `appointments` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `booking_code` varchar(30) NOT NULL,
  `business_id` int(11) NOT NULL,
  `customer_id` int(11) NOT NULL,
  `service_id` int(11) NOT NULL,
  `date` date NOT NULL,
  `start_time` varchar(5) NOT NULL,
  `end_time` varchar(5) NOT NULL,
  `status` varchar(20) NOT NULL DEFAULT 'pending',
  `note` text NOT NULL DEFAULT '',
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `source` varchar(32) NOT NULL DEFAULT 'customer',
  PRIMARY KEY (`id`),
  UNIQUE KEY `booking_code` (`booking_code`),
  KEY `fk_appt_service` (`service_id`),
  KEY `idx_appt_business_date` (`business_id`,`date`),
  KEY `idx_appt_customer` (`customer_id`),
  KEY `idx_appt_business_customer` (`business_id`,`customer_id`),
  CONSTRAINT `fk_appt_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_appt_service` FOREIGN KEY (`service_id`) REFERENCES `services` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `appointments`
--

LOCK TABLES `appointments` WRITE;
/*!40000 ALTER TABLE `appointments` DISABLE KEYS */;
INSERT INTO `appointments` VALUES (1,'APT-1001',1,1,5,'2026-08-26','11:00','11:20','rejected','Naan evening pola varean bro','2026-08-24 21:51:02','customer'),(2,'APT-1002',741,8,6,'2026-08-27','12:20','12:40','pending','','2026-08-25 09:36:14','customer'),(3,'APT-1003',741,8,6,'2026-08-26','10:00','10:20','pending','','2026-08-25 09:36:48','customer'),(4,'APT-1004',741,9,6,'2026-08-26','09:00','09:20','pending','','2026-08-25 09:37:06','customer'),(5,'APT-1005',741,8,6,'2026-08-26','09:20','09:40','pending','','2026-08-25 09:37:19','customer'),(6,'APT-1006',741,8,6,'2026-08-26','09:40','10:00','pending','','2026-08-25 09:37:34','customer'),(7,'APT-1007',137,10,7,'2026-08-25','12:00','12:15','completed','','2026-08-25 10:47:28','customer'),(8,'APT-1008',137,10,7,'2026-08-25','14:00','14:15','completed','','2026-08-25 10:58:47','customer'),(9,'APT-1009',741,8,6,'2026-08-26','11:40','12:00','cancelled','','2026-08-25 12:08:53','customer'),(10,'APT-1010',741,11,6,'2026-08-26','10:20','10:40','pending','','2026-08-25 12:12:03','customer'),(11,'APT-1011',137,12,7,'2026-08-25','16:00','16:15','cancelled','','2026-08-25 12:14:51','customer'),(12,'APT-1012',137,12,7,'2026-08-26','11:00','11:15','completed','','2026-08-25 12:15:18','business'),(13,'APT-1013',212,13,9,'2026-09-03','10:30','12:00','rejected','5 hours','2026-09-02 15:48:24','business'),(14,'APT-1014',212,14,10,'2026-09-02','16:00','17:30','completed','','2026-09-02 15:51:26','business'),(15,'APT-1015',212,13,10,'2026-09-05','16:30','18:00','rejected','','2026-09-02 15:51:55','business'),(16,'APT-1016',212,15,10,'2026-09-12','16:30','18:00','rejected','','2026-09-02 15:52:45','business'),(17,'APT-1017',212,16,10,'2026-09-05','14:30','16:00','rejected','','2026-09-02 15:53:52','business'),(18,'APT-1018',212,17,9,'2026-09-19','16:30','18:00','pending','','2026-09-02 15:54:24','business'),(19,'APT-1019',212,18,9,'2026-09-05','16:30','18:00','rejected','','2026-09-02 15:55:09','business'),(20,'APT-1020',212,19,10,'2026-09-19','15:00','16:30','pending','','2026-09-02 15:56:03','business'),(21,'APT-1021',212,20,10,'2026-09-03','14:30','16:00','pending','','2026-09-02 15:57:06','business'),(22,'APT-1022',212,21,10,'2026-09-03','09:30','11:00','completed','','2026-09-02 15:57:58','business'),(23,'APT-1023',212,22,10,'2026-09-03','11:30','13:00','pending','','2026-09-02 16:19:30','customer');
/*!40000 ALTER TABLE `appointments` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `businesses`
--

DROP TABLE IF EXISTS `businesses`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `businesses` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `business_code` varchar(20) NOT NULL,
  `name` varchar(255) NOT NULL,
  `owner_name` varchar(255) NOT NULL,
  `mobile` varchar(20) NOT NULL,
  `email` varchar(255) NOT NULL,
  `password_hash` text NOT NULL,
  `category` varchar(100) NOT NULL,
  `address` text NOT NULL DEFAULT '',
  `working_days` text NOT NULL DEFAULT '[1,2,3,4,5,6]',
  `open_time` varchar(5) NOT NULL DEFAULT '09:00',
  `close_time` varchar(5) NOT NULL DEFAULT '18:00',
  `slot_duration` int(11) NOT NULL DEFAULT 30,
  `break_start` varchar(5) DEFAULT NULL,
  `break_end` varchar(5) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `business_id` int(11) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `business_code` (`business_code`),
  UNIQUE KEY `mobile` (`mobile`),
  UNIQUE KEY `email` (`email`),
  UNIQUE KEY `business_id` (`business_id`),
  KEY `idx_businesses_business_id` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `businesses`
--

LOCK TABLES `businesses` WRITE;
/*!40000 ALTER TABLE `businesses` DISABLE KEYS */;
INSERT INTO `businesses` VALUES (1,'CVG673','Saloon Shop','Santhosh Sivan','9025427271','ssivan361@gmail.com','scrypt$51eaddad972ff3223fe9237b512b26ce$a1478a721e3948dae66e224129fb25ec7273fa4a68b2c68a13c21e4ca4522fdc0f2ecd7f6456e4bc4d3c838ce1f0c4dbe7380b93c3712f761a76eeef6690b2dc','Salon','Madurai','[1,2,3,4,5,6]','09:00','18:00',30,NULL,NULL,'2026-08-24 21:42:05',137),(2,'4XUZAG','New Shop','Santhosh','90283211141','ssivan232003@gmail.com','scrypt$a713b8dd378ba591c085648627acb0cf$bb7f441588e55ec8dd73467c51c22bb1937767b0ce8dfeb96b115f2883e0847c0422a60826e104c6d48d7d1bcd1d38ed3d4ad47e9e1d232e64289f6c5311f47b','Consultant','Madurai','[1,2,3,4,5,6]','09:00','18:00',20,NULL,NULL,'2026-08-25 09:19:19',741),(3,'WL3E2V','Hotel Rooms','John Wilson','9834584575','sivan@gmail.com','scrypt$4316693df8bdf2c4a6eaf9a7a19966db$ad4f6684f5f1e89568ed54402336aa5717c085188595b79ddadc99ff791bbfa16f3b69b9be652e9d774252d309e2340636dadcdf2c15de367dd944298e5d8e80','Other','Madurai','[1,2,3,4,5,6]','09:00','18:00',30,'13:00','14:00','2026-09-02 15:45:17',212);
/*!40000 ALTER TABLE `businesses` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `counters`
--

DROP TABLE IF EXISTS `counters`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `counters` (
  `name` varchar(50) NOT NULL,
  `value` int(11) NOT NULL,
  PRIMARY KEY (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `counters`
--

LOCK TABLES `counters` WRITE;
/*!40000 ALTER TABLE `counters` DISABLE KEYS */;
INSERT INTO `counters` VALUES ('booking',1023);
/*!40000 ALTER TABLE `counters` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `customers`
--

DROP TABLE IF EXISTS `customers`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `customers` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `business_id` int(11) NOT NULL,
  `name` varchar(255) NOT NULL,
  `mobile` varchar(20) NOT NULL,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  `phone` varchar(20) NOT NULL DEFAULT '',
  `password_hash` text DEFAULT NULL,
  `email` varchar(255) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_customer_mobile` (`business_id`,`mobile`),
  KEY `idx_customer_business_id` (`business_id`,`id`),
  KEY `idx_customer_business_phone` (`business_id`,`phone`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `customers`
--

LOCK TABLES `customers` WRITE;
/*!40000 ALTER TABLE `customers` DISABLE KEYS */;
INSERT INTO `customers` VALUES (1,1,'Santhosh Sivan H','9025427271','2026-08-24 21:51:02','9025427271',NULL,NULL),(8,741,'Santhosh','9025427271','2026-08-25 09:34:22','9025427271','scrypt$ec0e4fdf37399d619ee706c6d3cac79d$9a3661b0d7121693c018d38a8b853e01f7ebd8263e1d28368cb8a45455d68f5faf2ba155f2c7a4ded4f27a4d5c8a78d694c9a8eb1b588ba51007f72b129d4af7','ssivan361@gmail.com'),(9,741,'Sivan','909876543','2026-08-25 09:35:12','909876543',NULL,'sivan@gmail.com'),(10,137,'Sannn','9025427271','2026-08-25 10:01:03','9025427271','scrypt$a1f461151a9da26ddb657d9b9b09bb85$e88944c105fdbc853aa90191cfc52db087b91d1d6a1fc736261e35db98333e6712bd272c40b653fb5bb0425aa8bb09f13063d908523f3efa42ac2e5c74b3670c','sivan23@gmail.com'),(11,741,'sivan','9025427270','2026-08-25 12:11:55','9025427270','scrypt$e1d3c119762291be3de020739c5a747a$0c0838b63edbb46f91700d56e2593de9ca42129e3f5999a6779d4067ab8db2c88e133c1cb3bd5a59920eaa03d52fb651b4b242477197ba6ff0552e1e03761e73','sivanee2@gmail.com'),(12,137,'Sivan','9025427270','2026-08-25 12:14:51','9025427270',NULL,NULL),(13,212,'Roman','9808675845','2026-09-02 15:46:35','9808675845',NULL,NULL),(14,212,'John Wilson','9454584587','2026-09-02 15:51:13','9454584587',NULL,NULL),(15,212,'Danial Bro','85384585589','2026-09-02 15:52:38','85384585589',NULL,NULL),(16,212,'Butler','64284584888','2026-09-02 15:53:42','64284584888',NULL,NULL),(17,212,'Ministers','8678675757','2026-09-02 15:54:14','8678675757',NULL,NULL),(18,212,'Brock Rook','9855545777','2026-09-02 15:55:04','9855545777',NULL,NULL),(19,212,'Wilson','9854584544','2026-09-02 15:55:59','9854584544',NULL,NULL),(20,212,'Thirupathi','98554574578','2026-09-02 15:57:01','98554574578',NULL,NULL),(21,212,'Tamilan','8658356486','2026-09-02 15:57:41','8658356486',NULL,NULL),(22,212,'Arumugam','9485934848','2026-09-02 16:09:18','9485934848','scrypt$2e9a3c40f635a0c863b7d6e40c89f3df$ea06ab10fe568aea9c83106247d15651ac738cbe114091e086bd147adf5041e0e27516e3f078f3dbb81fda6870f6da312ab666e888310b496e274cf1611ce021','arumugam@gmail.com');
/*!40000 ALTER TABLE `customers` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `holidays`
--

DROP TABLE IF EXISTS `holidays`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `holidays` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `business_id` int(11) NOT NULL,
  `date` date NOT NULL,
  `reason` varchar(255) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_business_date` (`business_id`,`date`),
  KEY `idx_holidays_business` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `holidays`
--

LOCK TABLES `holidays` WRITE;
/*!40000 ALTER TABLE `holidays` DISABLE KEYS */;
/*!40000 ALTER TABLE `holidays` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `services`
--

DROP TABLE IF EXISTS `services`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `services` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `business_id` int(11) NOT NULL,
  `name` varchar(255) NOT NULL,
  `duration_min` int(11) NOT NULL,
  `price` decimal(10,2) NOT NULL DEFAULT 0.00,
  `active` tinyint(1) NOT NULL DEFAULT 1,
  `created_at` datetime NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  KEY `idx_services_business` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `services`
--

LOCK TABLES `services` WRITE;
/*!40000 ALTER TABLE `services` DISABLE KEYS */;
INSERT INTO `services` VALUES (5,1,'Hair Cut',20,30.00,1,'2026-08-24 21:50:25'),(6,741,'Hair Cut',20,200.00,1,'2026-08-25 09:35:45'),(7,137,'525252',15,0.00,1,'2026-08-25 10:47:14'),(8,137,'efgegqw',30,0.00,1,'2026-08-27 09:20:28'),(9,212,'VIP Room(AC)',90,120.00,1,'2026-09-02 15:47:25'),(10,212,'1st Floor Room(AC)',90,200.00,1,'2026-09-02 15:49:06'),(11,212,'2nd Floor Room(AC)',90,20.00,1,'2026-09-02 15:49:52');
/*!40000 ALTER TABLE `services` ENABLE KEYS */;
UNLOCK TABLES;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-09-14 13:39:28
