# A Klipper module for the proof: keeps Klipper's main thread busy, as add-ons on a slow PC do.
# DW_BUSY MS=150 TIMES=4 EVERY=1 COUNT=100: works for 150 ms of real time, four times in a row,
# after each second of Klipper's time, 100 times. Klipper looks for other work between the four.
# DW_SLEEP S=0.5: calls time.sleep(0.5), as some add-ons do, and says how long Klipper thinks it took.
# Just before, its thread is sent a wake-up, which it can only notice afterwards.
import time


class DwBusy:
    def __init__(self, config):
        self.reactor = config.get_printer().get_reactor()
        self.ms = self.every = self.times = self.left = self.turn = 0
        self.timer = self.reactor.register_timer(self.work)
        gcode = config.get_printer().lookup_object("gcode")
        gcode.register_command("DW_BUSY", self.cmd_DW_BUSY)
        gcode.register_command("DW_SLEEP", self.cmd_DW_SLEEP)

    def cmd_DW_BUSY(self, gcmd):
        self.ms = gcmd.get_float("MS", 150.0)
        self.times = gcmd.get_int("TIMES", 4)
        self.every = gcmd.get_float("EVERY", 1.0)
        self.left = gcmd.get_int("COUNT", 0) * self.times
        self.reactor.update_timer(self.timer, self.reactor.NOW)

    def cmd_DW_SLEEP(self, gcmd):
        self.reactor.register_async_callback(lambda eventtime: None)
        start = self.reactor.monotonic()
        time.sleep(gcmd.get_float("S", 0.5))
        gcmd.respond_info(f"slept {self.reactor.monotonic() - start:.6f} s")

    def work(self, eventtime):
        if self.left <= 0:
            return self.reactor.NEVER
        self.left -= 1
        end = time.perf_counter() + self.ms / 1000.0
        while time.perf_counter() < end:
            pass
        return self.reactor.NOW if self.left % self.times else eventtime + self.every


def load_config(config):
    return DwBusy(config)
