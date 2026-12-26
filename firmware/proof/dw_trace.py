# Diagnostic Klipper plugin for firmware/proof: logs when Klipper thinks each probe triggered,
# in simulated time, to compare with the stub machine's log. Changes nothing.
import logging
from . import homing


def load_config(config):
    printer = config.get_printer()
    note_home_end = homing.StepperPosition.note_home_end

    def traced(self, trigger_time):
        note_home_end(self, trigger_time)
        if self.stepper_name != "stepper_z":
            return
        mcu = printer.lookup_object("mcu")
        seconds = mcu.print_time_to_clock(trigger_time) / mcu.seconds_to_clock(1.0)
        logging.info("dw_trace: trigger at %.6f start %d trig %d halt %d cmd %.6f",
                     seconds, self.start_pos, self.trig_pos, self.halt_pos, self.start_cmd_pos)

    homing.StepperPosition.note_home_end = traced
    return object()
