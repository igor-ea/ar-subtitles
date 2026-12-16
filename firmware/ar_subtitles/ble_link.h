#pragma once

// ---------------------------------------------------------------------------
// The same line protocol over Bluetooth LE, so the glasses can lose the USB
// cable and take their text from a phone.
//
// It is the Nordic UART Service: one characteristic the phone writes command
// bytes into, one the board notifies replies on. Not a standard anyone needs,
// but every BLE terminal app and library already speaks it, which makes the
// board testable from a phone before our own app exists.
//
// Bytes from the phone arrive on the Bluetooth task, not on loop(), so they
// go through a FreeRTOS stream buffer and loop() frames them into lines the
// same way it does serial. Nothing else is shared between the two tasks.
// ---------------------------------------------------------------------------

#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLE2902.h>
#include <freertos/FreeRTOS.h>
#include <freertos/stream_buffer.h>

namespace ble {

static const char *const SERVICE = "6E400001-B5A3-F393-E0A9-E50E24DCCA9E";
static const char *const RX_CHAR = "6E400002-B5A3-F393-E0A9-E50E24DCCA9E";
static const char *const TX_CHAR = "6E400003-B5A3-F393-E0A9-E50E24DCCA9E";

// A few commands' worth. The phone paces itself much as the USB host does,
// so this only has to absorb a burst while a frame is being pushed.
static const size_t INBOX_BYTES = 2048;

// Notifications go out at the smallest payload every central accepts. The
// replies are short and rare, so negotiating a larger MTU buys nothing.
static const size_t NOTIFY_BYTES = 20;

static StreamBufferHandle_t inbox = nullptr;
static BLECharacteristic *tx = nullptr;
static volatile bool connected = false;

class RxCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override {
    auto value = c->getValue();
    // Never block the Bluetooth task: if loop() has fallen this far behind,
    // dropping bytes is better than stalling the radio.
    xStreamBufferSend(inbox, value.c_str(), value.length(), 0);
  }
};

class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { connected = true; }
  void onDisconnect(BLEServer *server) override {
    connected = false;
    // Advertising stops on connect; without this the glasses could only
    // ever be found once per power-up.
    server->startAdvertising();
  }
};

static void begin(const char *name) {
  inbox = xStreamBufferCreate(INBOX_BYTES, 1);

  BLEDevice::init(name);
  // Let the phone write a whole command in one packet when it can.
  BLEDevice::setMTU(247);

  BLEServer *server = BLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());

  BLEService *service = server->createService(SERVICE);
  BLECharacteristic *rx = service->createCharacteristic(
      RX_CHAR,
      BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
  rx->setCallbacks(new RxCallbacks());

  tx = service->createCharacteristic(TX_CHAR, BLECharacteristic::PROPERTY_NOTIFY);
  tx->addDescriptor(new BLE2902());

  service->start();
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(SERVICE);
  adv->setScanResponse(true);
  BLEDevice::startAdvertising();
}

/** Copies whatever the phone has sent so far, without waiting. */
static size_t read(char *buf, size_t max) {
  return inbox ? xStreamBufferReceive(inbox, buf, max, 0) : 0;
}

/**
 * Everything the firmware prints goes to the USB port and, line by line, to
 * a connected phone. Replies are only useful whole, so a line is held until
 * its newline and then sent in notification-sized pieces.
 */
class Tee : public Print {
 public:
  size_t write(uint8_t c) override {
    Serial.write(c);
    if (!connected) {
      len_ = 0;
      return 1;
    }
    line_[len_++] = (char)c;
    if (c == '\n' || len_ == sizeof(line_)) push();
    return 1;
  }

  using Print::write;

 private:
  void push() {
    for (size_t off = 0; off < len_; off += NOTIFY_BYTES) {
      const size_t n = len_ - off < NOTIFY_BYTES ? len_ - off : NOTIFY_BYTES;
      tx->setValue((uint8_t *)line_ + off, n);
      tx->notify();
    }
    len_ = 0;
  }

  char line_[160];
  size_t len_ = 0;
};

}  // namespace ble
