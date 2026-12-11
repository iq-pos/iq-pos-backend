-- MariaDB dump 10.19  Distrib 10.4.32-MariaDB, for Win64 (AMD64)
--
-- Host: localhost    Database: ecommerce_db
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
-- Current Database: `ecommerce_db`
--

CREATE DATABASE /*!32312 IF NOT EXISTS*/ `ecommerce_db` /*!40100 DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci */;

USE `ecommerce_db`;

--
-- Table structure for table `addresses`
--

DROP TABLE IF EXISTS `addresses`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `addresses` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `userId` int(10) unsigned NOT NULL,
  `label` enum('home','work','other') NOT NULL DEFAULT 'home',
  `fullName` varchar(120) NOT NULL,
  `phone` varchar(20) NOT NULL,
  `addressLine1` varchar(200) NOT NULL,
  `addressLine2` varchar(200) DEFAULT NULL,
  `landmark` varchar(150) DEFAULT NULL,
  `city` varchar(100) NOT NULL,
  `state` varchar(100) NOT NULL,
  `postalCode` varchar(12) NOT NULL,
  `country` varchar(100) NOT NULL DEFAULT 'India',
  `isDefault` tinyint(1) NOT NULL DEFAULT 0,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  KEY `addresses_user_id` (`userId`),
  CONSTRAINT `addresses_ibfk_1` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `addresses`
--

LOCK TABLES `addresses` WRITE;
/*!40000 ALTER TABLE `addresses` DISABLE KEYS */;
INSERT INTO `addresses` VALUES (1,3,'home','PC International Pte Ltd','9025427271','1st AR Thoppu 1st Street','Andalpuarm','SINGAPORE','Singapore','Kuala Lumpur','636434','India',1,'2026-09-02 07:27:21','2026-09-02 07:27:21');
/*!40000 ALTER TABLE `addresses` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `brands`
--

DROP TABLE IF EXISTS `brands`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `brands` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(120) NOT NULL,
  `slug` varchar(140) NOT NULL,
  `logo` varchar(500) DEFAULT NULL,
  `description` text DEFAULT NULL,
  `isActive` tinyint(1) NOT NULL DEFAULT 1,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `name` (`name`),
  UNIQUE KEY `slug` (`slug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `brands`
--

LOCK TABLES `brands` WRITE;
/*!40000 ALTER TABLE `brands` DISABLE KEYS */;
INSERT INTO `brands` VALUES (1,'Raymond','raymond','/uploads/img-1788335586484-ozalyk.png','Raymond Since 1967',1,'2026-09-02 07:53:08','2026-09-02 07:53:22'),(2,'Suxuz Mens Wear','suxuz-mens-wear','/uploads/img-1788335631727-jq5ju9.jpg',NULL,1,'2026-09-02 07:53:53','2026-09-02 07:53:53');
/*!40000 ALTER TABLE `brands` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `cart_items`
--

DROP TABLE IF EXISTS `cart_items`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `cart_items` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `cartId` int(10) unsigned NOT NULL,
  `productId` int(10) unsigned NOT NULL,
  `variantId` int(10) unsigned DEFAULT NULL,
  `quantity` int(11) NOT NULL DEFAULT 1,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `cart_items_unique_line` (`cartId`,`productId`,`variantId`),
  KEY `productId` (`productId`),
  KEY `variantId` (`variantId`),
  CONSTRAINT `cart_items_ibfk_1` FOREIGN KEY (`cartId`) REFERENCES `carts` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `cart_items_ibfk_2` FOREIGN KEY (`productId`) REFERENCES `products` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `cart_items_ibfk_3` FOREIGN KEY (`variantId`) REFERENCES `product_variants` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `cart_items`
--

LOCK TABLES `cart_items` WRITE;
/*!40000 ALTER TABLE `cart_items` DISABLE KEYS */;
/*!40000 ALTER TABLE `cart_items` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `carts`
--

DROP TABLE IF EXISTS `carts`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `carts` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `userId` int(10) unsigned NOT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `userId` (`userId`),
  CONSTRAINT `carts_ibfk_1` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `carts`
--

LOCK TABLES `carts` WRITE;
/*!40000 ALTER TABLE `carts` DISABLE KEYS */;
INSERT INTO `carts` VALUES (1,1,'2026-08-14 14:49:19','2026-08-14 14:49:19'),(2,2,'2026-08-14 14:59:00','2026-08-14 14:59:00'),(3,3,'2026-09-02 06:43:35','2026-09-02 06:43:35');
/*!40000 ALTER TABLE `carts` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `categories`
--

DROP TABLE IF EXISTS `categories`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `categories` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(120) NOT NULL,
  `slug` varchar(140) NOT NULL,
  `description` text DEFAULT NULL,
  `image` varchar(500) DEFAULT NULL,
  `parentId` int(10) unsigned DEFAULT NULL,
  `isActive` tinyint(1) NOT NULL DEFAULT 1,
  `sortOrder` int(11) NOT NULL DEFAULT 0,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `slug` (`slug`),
  KEY `parentId` (`parentId`),
  CONSTRAINT `categories_ibfk_1` FOREIGN KEY (`parentId`) REFERENCES `categories` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `categories`
--

LOCK TABLES `categories` WRITE;
/*!40000 ALTER TABLE `categories` DISABLE KEYS */;
INSERT INTO `categories` VALUES (2,'Ala Shirt','ala-shirt',NULL,'/uploads/img-1788331888637-6o9fvk.jpg',NULL,1,4,'2026-09-02 06:50:57','2026-09-02 06:51:30'),(3,'T-Shirt Black Section','t-shirt-black-section',NULL,'/uploads/img-1788332344985-biy22f.jpg',NULL,1,5,'2026-09-02 06:59:08','2026-09-02 06:59:08');
/*!40000 ALTER TABLE `categories` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `coupons`
--

DROP TABLE IF EXISTS `coupons`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `coupons` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `code` varchar(40) NOT NULL,
  `description` varchar(255) DEFAULT NULL,
  `discountType` enum('percent','fixed') NOT NULL DEFAULT 'percent',
  `discountValue` decimal(10,2) NOT NULL,
  `minOrderValue` decimal(10,2) NOT NULL DEFAULT 0.00,
  `maxDiscount` decimal(10,2) DEFAULT NULL,
  `startsAt` datetime DEFAULT NULL,
  `expiresAt` datetime DEFAULT NULL,
  `usageLimit` int(11) DEFAULT NULL,
  `usedCount` int(11) NOT NULL DEFAULT 0,
  `isActive` tinyint(1) NOT NULL DEFAULT 1,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `code` (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `coupons`
--

LOCK TABLES `coupons` WRITE;
/*!40000 ALTER TABLE `coupons` DISABLE KEYS */;
/*!40000 ALTER TABLE `coupons` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `order_items`
--

DROP TABLE IF EXISTS `order_items`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `order_items` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `orderId` int(10) unsigned NOT NULL,
  `productId` int(10) unsigned DEFAULT NULL,
  `variantId` int(10) unsigned DEFAULT NULL,
  `sellerId` int(10) unsigned DEFAULT NULL,
  `productName` varchar(200) NOT NULL,
  `productSlug` varchar(240) DEFAULT NULL,
  `brandName` varchar(120) DEFAULT NULL,
  `variantLabel` varchar(120) DEFAULT NULL,
  `sku` varchar(80) DEFAULT NULL,
  `image` varchar(1000) DEFAULT NULL,
  `originalPrice` decimal(10,2) NOT NULL,
  `unitPrice` decimal(10,2) NOT NULL,
  `quantity` int(11) NOT NULL,
  `lineTotal` decimal(10,2) NOT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  KEY `variantId` (`variantId`),
  KEY `order_items_order_id` (`orderId`),
  KEY `order_items_product_id` (`productId`),
  KEY `order_items_seller_id` (`sellerId`),
  CONSTRAINT `order_items_ibfk_1` FOREIGN KEY (`orderId`) REFERENCES `orders` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `order_items_ibfk_2` FOREIGN KEY (`productId`) REFERENCES `products` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `order_items_ibfk_3` FOREIGN KEY (`variantId`) REFERENCES `product_variants` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `order_items`
--

LOCK TABLES `order_items` WRITE;
/*!40000 ALTER TABLE `order_items` DISABLE KEYS */;
INSERT INTO `order_items` VALUES (1,1,2,20,NULL,'Blue Whale Shirt','blue-whale-shirt',NULL,'Blue','BLUE-BLUE','/uploads/img-1788332405378-su5cjp.jpg',2000.00,300.00,3,900.00,'2026-09-02 07:33:21','2026-09-02 07:33:21'),(2,2,1,27,NULL,'Orange T-Shirt','orange-t-shirt',NULL,'Large','ORAN-LARGE','/uploads/img-1788331947495-uvlsho.jpg',2000.00,100.00,1,100.00,'2026-09-02 07:38:37','2026-09-02 07:38:37'),(3,2,2,23,NULL,'Blue Whale Shirt','blue-whale-shirt',NULL,'White','BLUE-WHITE','/uploads/img-1788332405378-su5cjp.jpg',2000.00,300.00,3,900.00,'2026-09-02 07:38:37','2026-09-02 07:38:37'),(4,3,2,21,NULL,'Blue Whale Shirt','blue-whale-shirt',NULL,'Green','BLUE-GREEN','/uploads/img-1788332405378-su5cjp.jpg',2000.00,300.00,8,2400.00,'2026-09-02 07:39:18','2026-09-02 07:39:18'),(5,4,1,26,NULL,'Orange T-Shirt','orange-t-shirt',NULL,'Medium','ORAN-MEDIUM','/uploads/img-1788331947495-uvlsho.jpg',2000.00,100.00,1,100.00,'2026-09-02 07:41:44','2026-09-02 07:41:44'),(6,5,2,19,NULL,'Blue Whale Shirt','blue-whale-shirt',NULL,'Red','BLUE-RED','/uploads/img-1788332405378-su5cjp.jpg',2000.00,300.00,1,300.00,'2026-09-02 07:43:38','2026-09-02 07:43:38'),(7,5,1,25,NULL,'Orange T-Shirt','orange-t-shirt',NULL,'Small','ORAN-SMALL','/uploads/img-1788331947495-uvlsho.jpg',2000.00,100.00,1,100.00,'2026-09-02 07:43:38','2026-09-02 07:43:38'),(8,6,2,21,NULL,'Blue Whale Shirt','blue-whale-shirt',NULL,'Green','BLUE-GREEN','/uploads/img-1788332405378-su5cjp.jpg',2000.00,300.00,1,300.00,'2026-09-02 07:58:27','2026-09-02 07:58:27');
/*!40000 ALTER TABLE `order_items` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `order_status_history`
--

DROP TABLE IF EXISTS `order_status_history`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `order_status_history` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `orderId` int(10) unsigned NOT NULL,
  `status` varchar(20) NOT NULL,
  `note` varchar(255) DEFAULT NULL,
  `changedById` int(10) unsigned DEFAULT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  KEY `changedById` (`changedById`),
  KEY `order_status_history_order_id` (`orderId`),
  CONSTRAINT `order_status_history_ibfk_1` FOREIGN KEY (`orderId`) REFERENCES `orders` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `order_status_history_ibfk_2` FOREIGN KEY (`changedById`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `order_status_history`
--

LOCK TABLES `order_status_history` WRITE;
/*!40000 ALTER TABLE `order_status_history` DISABLE KEYS */;
INSERT INTO `order_status_history` VALUES (1,1,'pending','Order placed',3,'2026-09-02 07:33:21','2026-09-02 07:33:21'),(2,2,'pending','Order placed',3,'2026-09-02 07:38:37','2026-09-02 07:38:37'),(3,3,'pending','Order placed',3,'2026-09-02 07:39:18','2026-09-02 07:39:18'),(4,1,'confirmed',NULL,6,'2026-09-02 07:40:11','2026-09-02 07:40:11'),(5,1,'processing',NULL,6,'2026-09-02 07:40:13','2026-09-02 07:40:13'),(6,1,'shipped',NULL,6,'2026-09-02 07:40:13','2026-09-02 07:40:13'),(7,1,'delivered',NULL,6,'2026-09-02 07:40:13','2026-09-02 07:40:13'),(8,4,'pending','Order placed',3,'2026-09-02 07:41:44','2026-09-02 07:41:44'),(9,5,'pending','Order created by John Cena',6,'2026-09-02 07:43:38','2026-09-02 07:43:38'),(10,5,'confirmed',NULL,6,'2026-09-02 07:43:41','2026-09-02 07:43:41'),(11,5,'processing',NULL,6,'2026-09-02 07:43:54','2026-09-02 07:43:54'),(12,5,'shipped',NULL,6,'2026-09-02 07:44:07','2026-09-02 07:44:07'),(13,5,'delivered',NULL,6,'2026-09-02 07:44:09','2026-09-02 07:44:09'),(14,6,'pending','Order placed',3,'2026-09-02 07:58:27','2026-09-02 07:58:27');
/*!40000 ALTER TABLE `order_status_history` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `orders`
--

DROP TABLE IF EXISTS `orders`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `orders` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `orderNumber` varchar(32) DEFAULT NULL,
  `userId` int(10) unsigned NOT NULL,
  `subtotal` decimal(10,2) NOT NULL DEFAULT 0.00,
  `productDiscount` decimal(10,2) NOT NULL DEFAULT 0.00,
  `couponDiscount` decimal(10,2) NOT NULL DEFAULT 0.00,
  `discount` decimal(10,2) NOT NULL DEFAULT 0.00,
  `deliveryCharge` decimal(10,2) NOT NULL DEFAULT 0.00,
  `total` decimal(10,2) NOT NULL DEFAULT 0.00,
  `couponId` int(10) unsigned DEFAULT NULL,
  `couponCode` varchar(40) DEFAULT NULL,
  `paymentMethodId` int(10) unsigned DEFAULT NULL,
  `paymentMethodCode` varchar(40) NOT NULL,
  `paymentMethodName` varchar(80) NOT NULL,
  `paymentStatus` enum('pending','paid','failed','refunded') NOT NULL DEFAULT 'pending',
  `status` enum('pending','confirmed','processing','shipped','delivered','cancelled') NOT NULL DEFAULT 'pending',
  `orderSource` enum('customer','seller') NOT NULL DEFAULT 'customer',
  `createdById` int(10) unsigned DEFAULT NULL,
  `addressId` int(10) unsigned DEFAULT NULL,
  `shippingFullName` varchar(120) NOT NULL,
  `shippingPhone` varchar(20) NOT NULL,
  `shippingAddressLine1` varchar(200) NOT NULL,
  `shippingAddressLine2` varchar(200) DEFAULT NULL,
  `shippingLandmark` varchar(150) DEFAULT NULL,
  `shippingCity` varchar(100) NOT NULL,
  `shippingState` varchar(100) NOT NULL,
  `shippingPostalCode` varchar(12) NOT NULL,
  `shippingCountry` varchar(100) NOT NULL DEFAULT 'India',
  `customerNote` varchar(500) DEFAULT NULL,
  `cancelReason` varchar(255) DEFAULT NULL,
  `placedAt` datetime NOT NULL,
  `confirmedAt` datetime DEFAULT NULL,
  `shippedAt` datetime DEFAULT NULL,
  `deliveredAt` datetime DEFAULT NULL,
  `cancelledAt` datetime DEFAULT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `orderNumber` (`orderNumber`),
  KEY `couponId` (`couponId`),
  KEY `paymentMethodId` (`paymentMethodId`),
  KEY `addressId` (`addressId`),
  KEY `orders_user_id` (`userId`),
  KEY `orders_status` (`status`),
  KEY `orders_payment_status` (`paymentStatus`),
  KEY `orders_order_number` (`orderNumber`),
  KEY `orders_order_source` (`orderSource`),
  KEY `orders_created_by_id` (`createdById`),
  CONSTRAINT `orders_ibfk_1` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `orders_ibfk_2` FOREIGN KEY (`couponId`) REFERENCES `coupons` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `orders_ibfk_3` FOREIGN KEY (`paymentMethodId`) REFERENCES `payment_methods` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `orders_ibfk_4` FOREIGN KEY (`createdById`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `orders_ibfk_5` FOREIGN KEY (`addressId`) REFERENCES `addresses` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `orders`
--

LOCK TABLES `orders` WRITE;
/*!40000 ALTER TABLE `orders` DISABLE KEYS */;
INSERT INTO `orders` VALUES (1,'ORD-20260902-00001',3,6000.00,5100.00,0.00,5100.00,0.00,900.00,NULL,NULL,1,'google_pay','Google Pay','paid','delivered','customer',NULL,1,'PC International Pte Ltd','9025427271','1st AR Thoppu 1st Street','Andalpuarm','SINGAPORE','Singapore','Kuala Lumpur','636434','India',NULL,NULL,'2026-09-02 07:33:21','2026-09-02 07:40:11','2026-09-02 07:40:13','2026-09-02 07:40:13',NULL,'2026-09-02 07:33:21','2026-09-02 07:40:13'),(2,'ORD-20260902-00002',3,8000.00,7000.00,0.00,7000.00,0.00,1000.00,NULL,NULL,1,'google_pay','Google Pay','paid','pending','customer',NULL,1,'PC International Pte Ltd','9025427271','1st AR Thoppu 1st Street','Andalpuarm','SINGAPORE','Singapore','Kuala Lumpur','636434','India',NULL,NULL,'2026-09-02 07:38:37',NULL,NULL,NULL,NULL,'2026-09-02 07:38:37','2026-09-02 07:38:37'),(3,'ORD-20260902-00003',3,16000.00,13600.00,0.00,13600.00,0.00,2400.00,NULL,NULL,1,'google_pay','Google Pay','paid','pending','customer',NULL,1,'PC International Pte Ltd','9025427271','1st AR Thoppu 1st Street','Andalpuarm','SINGAPORE','Singapore','Kuala Lumpur','636434','India',NULL,NULL,'2026-09-02 07:39:18',NULL,NULL,NULL,NULL,'2026-09-02 07:39:18','2026-09-02 07:39:18'),(4,'ORD-20260902-00004',3,2000.00,1900.00,0.00,1900.00,49.00,149.00,NULL,NULL,1,'google_pay','Google Pay','paid','pending','customer',NULL,1,'PC International Pte Ltd','9025427271','1st AR Thoppu 1st Street','Andalpuarm','SINGAPORE','Singapore','Kuala Lumpur','636434','India',NULL,NULL,'2026-09-02 07:41:44',NULL,NULL,NULL,NULL,'2026-09-02 07:41:44','2026-09-02 07:41:44'),(5,'ORD-20260902-00005',3,4000.00,3600.00,0.00,3600.00,49.00,449.00,NULL,NULL,1,'google_pay','Google Pay','paid','delivered','seller',6,1,'PC International Pte Ltd','9025427271','1st AR Thoppu 1st Street','Andalpuarm','SINGAPORE','Singapore','Kuala Lumpur','636434','India',NULL,NULL,'2026-09-02 07:43:38','2026-09-02 07:43:41','2026-09-02 07:44:07','2026-09-02 07:44:09',NULL,'2026-09-02 07:43:38','2026-09-02 07:44:09'),(6,'ORD-20260902-00006',3,2000.00,1700.00,0.00,1700.00,49.00,349.00,NULL,NULL,1,'google_pay','Google Pay','paid','pending','customer',NULL,1,'PC International Pte Ltd','9025427271','1st AR Thoppu 1st Street','Andalpuarm','SINGAPORE','Singapore','Kuala Lumpur','636434','India',NULL,NULL,'2026-09-02 07:58:27',NULL,NULL,NULL,NULL,'2026-09-02 07:58:27','2026-09-02 07:58:27');
/*!40000 ALTER TABLE `orders` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `payment_methods`
--

DROP TABLE IF EXISTS `payment_methods`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `payment_methods` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(80) NOT NULL,
  `code` varchar(40) NOT NULL,
  `description` varchar(255) DEFAULT NULL,
  `instructions` varchar(255) DEFAULT NULL,
  `icon` varchar(500) DEFAULT NULL,
  `isActive` tinyint(1) NOT NULL DEFAULT 1,
  `isPermanent` tinyint(1) NOT NULL DEFAULT 0,
  `settlesImmediately` tinyint(1) NOT NULL DEFAULT 1,
  `sortOrder` int(11) NOT NULL DEFAULT 0,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `code` (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `payment_methods`
--

LOCK TABLES `payment_methods` WRITE;
/*!40000 ALTER TABLE `payment_methods` DISABLE KEYS */;
INSERT INTO `payment_methods` VALUES (1,'Google Pay','google_pay','Pay Instantly',NULL,NULL,1,0,1,6,'2026-09-02 07:31:08','2026-09-02 07:31:08'),(2,'Phone Pe','phone_pe','Pay Instantly',NULL,NULL,1,0,1,4,'2026-09-02 07:59:11','2026-09-02 07:59:11');
/*!40000 ALTER TABLE `payment_methods` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `product_images`
--

DROP TABLE IF EXISTS `product_images`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `product_images` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `productId` int(10) unsigned NOT NULL,
  `url` varchar(1000) NOT NULL,
  `alt` varchar(200) DEFAULT NULL,
  `isPrimary` tinyint(1) NOT NULL DEFAULT 0,
  `sortOrder` int(11) NOT NULL DEFAULT 0,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  KEY `product_images_product_id` (`productId`),
  CONSTRAINT `product_images_ibfk_1` FOREIGN KEY (`productId`) REFERENCES `products` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `product_images`
--

LOCK TABLES `product_images` WRITE;
/*!40000 ALTER TABLE `product_images` DISABLE KEYS */;
INSERT INTO `product_images` VALUES (3,2,'/uploads/img-1788332405378-su5cjp.jpg',NULL,1,0,'2026-09-02 07:21:45','2026-09-02 07:21:45'),(4,1,'/uploads/img-1788331947495-uvlsho.jpg',NULL,1,0,'2026-09-02 07:21:53','2026-09-02 07:21:53');
/*!40000 ALTER TABLE `product_images` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `product_variants`
--

DROP TABLE IF EXISTS `product_variants`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `product_variants` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `productId` int(10) unsigned NOT NULL,
  `sku` varchar(80) DEFAULT NULL,
  `size` varchar(50) DEFAULT NULL,
  `color` varchar(50) DEFAULT NULL,
  `price` decimal(10,2) DEFAULT NULL,
  `discountPrice` decimal(10,2) DEFAULT NULL,
  `stock` int(11) NOT NULL DEFAULT 0,
  `image` varchar(1000) DEFAULT NULL,
  `isActive` tinyint(1) NOT NULL DEFAULT 1,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `sku` (`sku`),
  KEY `product_variants_product_id` (`productId`),
  CONSTRAINT `product_variants_ibfk_1` FOREIGN KEY (`productId`) REFERENCES `products` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `product_variants`
--

LOCK TABLES `product_variants` WRITE;
/*!40000 ALTER TABLE `product_variants` DISABLE KEYS */;
INSERT INTO `product_variants` VALUES (19,2,'BLUE-RED',NULL,'Red',NULL,NULL,16,NULL,1,'2026-09-02 07:21:45','2026-09-02 07:43:38'),(20,2,'BLUE-BLUE',NULL,'Blue',NULL,NULL,14,NULL,1,'2026-09-02 07:21:45','2026-09-02 07:33:21'),(21,2,'BLUE-GREEN',NULL,'Green',NULL,NULL,8,NULL,1,'2026-09-02 07:21:45','2026-09-02 07:58:27'),(22,2,'BLUE-BLACK',NULL,'Black',NULL,NULL,17,NULL,1,'2026-09-02 07:21:45','2026-09-02 07:21:45'),(23,2,'BLUE-WHITE',NULL,'White',NULL,NULL,14,NULL,1,'2026-09-02 07:21:45','2026-09-02 07:38:37'),(24,2,'BLUE-YELLOW',NULL,'Yellow',NULL,NULL,17,NULL,1,'2026-09-02 07:21:45','2026-09-02 07:21:45'),(25,1,'ORAN-SMALL','Small',NULL,NULL,NULL,9,NULL,1,'2026-09-02 07:21:53','2026-09-02 07:43:38'),(26,1,'ORAN-MEDIUM','Medium',NULL,NULL,NULL,9,NULL,1,'2026-09-02 07:21:53','2026-09-02 07:41:44'),(27,1,'ORAN-LARGE','Large',NULL,NULL,NULL,9,NULL,1,'2026-09-02 07:21:53','2026-09-02 07:38:37');
/*!40000 ALTER TABLE `product_variants` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `products`
--

DROP TABLE IF EXISTS `products`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `products` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(200) NOT NULL,
  `slug` varchar(240) NOT NULL,
  `description` text DEFAULT NULL,
  `price` decimal(10,2) NOT NULL,
  `discountPrice` decimal(10,2) DEFAULT NULL,
  `stock` int(11) NOT NULL DEFAULT 0,
  `categoryId` int(10) unsigned NOT NULL,
  `brandId` int(10) unsigned DEFAULT NULL,
  `sellerId` int(10) unsigned DEFAULT NULL,
  `isActive` tinyint(1) NOT NULL DEFAULT 1,
  `isFeatured` tinyint(1) NOT NULL DEFAULT 0,
  `rating` decimal(3,2) NOT NULL DEFAULT 0.00,
  `numReviews` int(11) NOT NULL DEFAULT 0,
  `soldCount` int(11) NOT NULL DEFAULT 0,
  `specifications` text DEFAULT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `slug` (`slug`),
  KEY `sellerId` (`sellerId`),
  KEY `products_category_id` (`categoryId`),
  KEY `products_brand_id` (`brandId`),
  KEY `products_is_active` (`isActive`),
  KEY `products_name` (`name`),
  CONSTRAINT `products_ibfk_1` FOREIGN KEY (`categoryId`) REFERENCES `categories` (`id`) ON UPDATE CASCADE,
  CONSTRAINT `products_ibfk_2` FOREIGN KEY (`brandId`) REFERENCES `brands` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `products_ibfk_3` FOREIGN KEY (`sellerId`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `products`
--

LOCK TABLES `products` WRITE;
/*!40000 ALTER TABLE `products` DISABLE KEYS */;
INSERT INTO `products` VALUES (1,'Orange T-Shirt','orange-t-shirt','',2000.00,100.00,7,2,NULL,NULL,1,0,0.00,0,3,'[]','2026-09-02 06:52:57','2026-09-02 07:43:38'),(2,'Blue Whale Shirt','blue-whale-shirt','',2000.00,300.00,1,2,NULL,NULL,1,0,0.00,0,16,'[]','2026-09-02 07:00:15','2026-09-02 07:58:27');
/*!40000 ALTER TABLE `products` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `settings`
--

DROP TABLE IF EXISTS `settings`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `settings` (
  `key` varchar(80) NOT NULL,
  `value` text DEFAULT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `settings`
--

LOCK TABLES `settings` WRITE;
/*!40000 ALTER TABLE `settings` DISABLE KEYS */;
INSERT INTO `settings` VALUES ('shopFirstName','T','2026-09-02 07:19:43','2026-09-02 07:20:17'),('shopSecondName','Shirt','2026-09-02 07:19:43','2026-09-02 07:20:17');
/*!40000 ALTER TABLE `settings` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `stock_movements`
--

DROP TABLE IF EXISTS `stock_movements`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `stock_movements` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `productId` int(10) unsigned NOT NULL,
  `variantId` int(10) unsigned DEFAULT NULL,
  `sellerId` int(10) unsigned DEFAULT NULL,
  `type` enum('initial','adjustment','order','cancellation') NOT NULL DEFAULT 'adjustment',
  `quantityChange` int(11) NOT NULL,
  `resultingStock` int(11) NOT NULL,
  `reason` varchar(255) DEFAULT NULL,
  `orderId` int(10) unsigned DEFAULT NULL,
  `createdById` int(10) unsigned DEFAULT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  KEY `variantId` (`variantId`),
  KEY `createdById` (`createdById`),
  KEY `stock_movements_product_id` (`productId`),
  KEY `stock_movements_seller_id` (`sellerId`),
  KEY `stock_movements_order_id` (`orderId`),
  KEY `stock_movements_created_at` (`createdAt`),
  CONSTRAINT `stock_movements_ibfk_1` FOREIGN KEY (`productId`) REFERENCES `products` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `stock_movements_ibfk_2` FOREIGN KEY (`variantId`) REFERENCES `product_variants` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `stock_movements_ibfk_3` FOREIGN KEY (`orderId`) REFERENCES `orders` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `stock_movements_ibfk_4` FOREIGN KEY (`createdById`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `stock_movements`
--

LOCK TABLES `stock_movements` WRITE;
/*!40000 ALTER TABLE `stock_movements` DISABLE KEYS */;
INSERT INTO `stock_movements` VALUES (1,2,20,NULL,'order',-3,14,'Order ORD-20260902-00001',1,3,'2026-09-02 07:33:21','2026-09-02 07:33:21'),(2,1,27,NULL,'order',-1,9,'Order ORD-20260902-00002',2,3,'2026-09-02 07:38:37','2026-09-02 07:38:37'),(3,2,23,NULL,'order',-3,14,'Order ORD-20260902-00002',2,3,'2026-09-02 07:38:37','2026-09-02 07:38:37'),(4,2,21,NULL,'order',-8,9,'Order ORD-20260902-00003',3,3,'2026-09-02 07:39:18','2026-09-02 07:39:18'),(5,1,26,NULL,'order',-1,9,'Order ORD-20260902-00004',4,3,'2026-09-02 07:41:44','2026-09-02 07:41:44'),(6,2,19,NULL,'order',-1,16,'Order ORD-20260902-00005 created by seller',5,6,'2026-09-02 07:43:38','2026-09-02 07:43:38'),(7,1,25,NULL,'order',-1,9,'Order ORD-20260902-00005 created by seller',5,6,'2026-09-02 07:43:38','2026-09-02 07:43:38'),(8,2,21,NULL,'order',-1,8,'Order ORD-20260902-00006',6,3,'2026-09-02 07:58:27','2026-09-02 07:58:27');
/*!40000 ALTER TABLE `stock_movements` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `users`
--

DROP TABLE IF EXISTS `users`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `users` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(100) NOT NULL,
  `email` varchar(160) NOT NULL,
  `password` varchar(255) NOT NULL,
  `phone` varchar(20) DEFAULT NULL,
  `role` enum('customer','seller','admin') NOT NULL DEFAULT 'customer',
  `avatar` varchar(500) DEFAULT NULL,
  `isActive` tinyint(1) NOT NULL DEFAULT 1,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `email` (`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `users`
--

LOCK TABLES `users` WRITE;
/*!40000 ALTER TABLE `users` DISABLE KEYS */;
INSERT INTO `users` VALUES (1,'Santhosh','santhoshsivan@warelycorp.com','$2b$10$fcyp5hpbqBYuqR4vZbxr/e3Va.DwLG3.138.xYNC1XLMssVEbFOEG','9025427271','customer',NULL,1,'2026-08-14 14:49:19','2026-08-14 14:49:19'),(2,'Santhosh Sivan','madurainz007@gmail.com','$2b$10$risEPgh7OHEP7feSf/dzKO0Cn7w/mflZuy0nc8DpUDXcGnceYLJtS','9025427271','customer',NULL,1,'2026-08-14 14:59:00','2026-08-14 14:59:00'),(3,'PC International Pte Ltd','santhoshsivan@gmail.com','$2b$10$RcO2zxxqD7Xq757Y35Equ.mr1kUhiCXIY3Wv.TntYO5IZ7ca4eHXK','9025427271','customer',NULL,1,'2026-09-02 06:43:35','2026-09-02 06:43:35'),(4,'T-Shirt Shop','santhosh@gmail.com','$2b$10$KLCoBJApQmLtX7ORb4n28.xLx49awJeAn7U2K7BMOi68xUWk0pz1y','9025427271','admin',NULL,1,'2026-09-02 06:44:42','2026-09-02 06:44:42'),(5,'Roman Cena','santwarely@gmail.com','$2b$10$MxaepTy/PN1PG8DUQl2eh.qVRH6HG/iPCT24tll8abwE6INeui.IC','9758587757','seller',NULL,1,'2026-09-02 06:54:24','2026-09-02 06:54:48'),(6,'John Cena','santsant@gmail.com','$2b$10$44NcIflwMA72KF/VwH/oEOjSqMHA5GrwNMbpIhjK6r5UEra7IozVG','9025427271','seller',NULL,1,'2026-09-02 06:55:22','2026-09-02 06:56:12');
/*!40000 ALTER TABLE `users` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `variations`
--

DROP TABLE IF EXISTS `variations`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `variations` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `name` varchar(100) NOT NULL,
  `values` text NOT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `variations`
--

LOCK TABLES `variations` WRITE;
/*!40000 ALTER TABLE `variations` DISABLE KEYS */;
INSERT INTO `variations` VALUES (1,'Size','[\"Small\",\"Medium\",\"Large\"]','2026-09-02 06:48:09','2026-09-02 06:48:28'),(2,'Color','[\"Red\",\"Blue\",\"Green\",\"Black\",\"White\",\"Yellow\"]','2026-09-02 06:48:34','2026-09-02 06:48:34');
/*!40000 ALTER TABLE `variations` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `wishlist_items`
--

DROP TABLE IF EXISTS `wishlist_items`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!40101 SET character_set_client = utf8 */;
CREATE TABLE `wishlist_items` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `userId` int(10) unsigned NOT NULL,
  `productId` int(10) unsigned NOT NULL,
  `createdAt` datetime NOT NULL,
  `updatedAt` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `wishlist_items_userId_productId_unique` (`userId`,`productId`),
  UNIQUE KEY `wishlist_items_unique` (`userId`,`productId`),
  KEY `productId` (`productId`),
  CONSTRAINT `wishlist_items_ibfk_1` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `wishlist_items_ibfk_2` FOREIGN KEY (`productId`) REFERENCES `products` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `wishlist_items`
--

LOCK TABLES `wishlist_items` WRITE;
/*!40000 ALTER TABLE `wishlist_items` DISABLE KEYS */;
/*!40000 ALTER TABLE `wishlist_items` ENABLE KEYS */;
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
