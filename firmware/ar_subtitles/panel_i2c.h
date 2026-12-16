#pragma once

// ---------------------------------------------------------------------------
// Hardware I2C for a panel that never acknowledges.
//
// The C3 board's bare-glass panel has its acknowledge output unwired. The
// Arduino Wire driver aborts at the first missing ACK, so nothing past the
// address reached the panel; U8g2's bit-banged I2C does not care about ACKs
// but pushed a frame in 166 ms, six frames a second, and the scroll visibly
// stepped.
//
// The ESP-IDF driver underneath Wire can be told not to check the ACK per
// byte. That keeps the hardware's speed and timing and simply stops
// listening for an answer that is never coming. A frame then goes out in
// about a tenth of the time.
//
// Plugged into U8g2 as its byte-level callback: U8g2 still builds every
// command and page, this only carries the bytes.
// ---------------------------------------------------------------------------

#include <U8g2lib.h>
#include <driver/i2c.h>

namespace panel_i2c {

static const i2c_port_t PORT = I2C_NUM_0;

// U8g2 hands over a transfer in pieces of at most 32 bytes plus a control
// byte; this holds one whole transfer.
static uint8_t buf[40];
static uint8_t len = 0;

// What the driver said, for the status line: a dark panel is otherwise
// indistinguishable from a working one, since nothing answers either way.
static esp_err_t initErr = ESP_OK;
static esp_err_t lastErr = ESP_OK;
static uint32_t failures = 0;

static uint8_t byteCallback(u8x8_t *u8x8, uint8_t msg, uint8_t argInt, void *argPtr) {
  switch (msg) {
    case U8X8_MSG_BYTE_INIT: {
      i2c_config_t conf = {};
      conf.mode = I2C_MODE_MASTER;
      conf.sda_io_num = AR_I2C_SDA;
      conf.scl_io_num = AR_I2C_SCL;
      conf.sda_pullup_en = GPIO_PULLUP_ENABLE;
      conf.scl_pullup_en = GPIO_PULLUP_ENABLE;
      conf.master.clk_speed = AR_PANEL_BUS_HZ;
      initErr = i2c_param_config(PORT, &conf);
      if (initErr == ESP_OK) initErr = i2c_driver_install(PORT, I2C_MODE_MASTER, 0, 0, 0);
      break;
    }

    case U8X8_MSG_BYTE_START_TRANSFER:
      len = 0;
      break;

    case U8X8_MSG_BYTE_SEND: {
      const uint8_t *data = (const uint8_t *)argPtr;
      while (argInt-- && len < sizeof(buf)) buf[len++] = *data++;
      break;
    }

    case U8X8_MSG_BYTE_END_TRANSFER: {
      i2c_cmd_handle_t cmd = i2c_cmd_link_create();
      i2c_master_start(cmd);
      // U8g2 keeps the address already shifted, with the write bit clear.
      // false: do not wait for an ACK, there will not be one.
      i2c_master_write_byte(cmd, u8x8_GetI2CAddress(u8x8), false);
      i2c_master_write(cmd, buf, len, false);
      i2c_master_stop(cmd);
      const esp_err_t err = i2c_master_cmd_begin(PORT, cmd, pdMS_TO_TICKS(20));
      if (err != ESP_OK) {
        lastErr = err;
        failures++;
      }
      i2c_cmd_link_delete(cmd);
      break;
    }

    case U8X8_MSG_BYTE_SET_DC:
      break;  // I2C carries command and data in the control byte instead

    default:
      return 0;
  }
  return 1;
}

}  // namespace panel_i2c

// The 72x40 panel on that bus. Shaped like U8g2's own classes so the rest of
// the sketch cannot tell it apart from them.
class U8G2_SSD1306_72X40_ER_F_NOACK_I2C : public U8G2 {
 public:
  explicit U8G2_SSD1306_72X40_ER_F_NOACK_I2C(const u8g2_cb_t *rotation) : U8G2() {
    u8g2_Setup_ssd1306_i2c_72x40_er_f(&u8g2, rotation, panel_i2c::byteCallback,
                                      u8x8_gpio_and_delay_arduino);
  }
};
