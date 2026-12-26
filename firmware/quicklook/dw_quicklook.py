# Quick look's add-on for Klipper's batch mode. `quicklook.py` puts it in Klipper's extras folder in
# a throwaway container; the simulated printers never load it.
#
# Batch output is what each board would be sent: no times, and clocks that start again from zero every
# 24 s. It doesn't say where in the file a move came from, or how hot anything should be. This adds:
#
# - a `debug_ping` in each board's output at every flush, with the board's full 64-bit clock. All
#   steps after it are later than that.
# - a file of notes, one JSON list per line, that `simd quicklook` reads beside the output. Its
#   reader is core/simd/src/quicklook/notes.rs.
#
# It changes nothing about how Klipper plans moves, with three exceptions, all said in the result:
# no bed mesh is used, since the bed is flat here; heating waits stop the toolhead, as they do on a
# printer; and a filament changer's commands do nothing but change the tool's number.
import json, re, struct, time

MAGIC = b"DW"
LINES_PER_NOTE = 40
LAYER = (";LAYER_CHANGE", ";LAYER:")
NOT_TESTED = "Klipper's batch mode pretends that every endstop and probe triggered."
SKIPPED = {
    "G28": ("homing", "Homing. Not tested: " + NOT_TESTED),
    "QUAD_GANTRY_LEVEL": ("leveling", "Leveling the gantry. Not tested: " + NOT_TESTED
                          + " The gantry is level here."),
    "Z_TILT_ADJUST": ("leveling", "Leveling the gantry. Not tested: " + NOT_TESTED
                      + " The gantry is level here."),
    "BED_MESH_CALIBRATE": ("leveling", "Measuring the bed. Not tested: " + NOT_TESTED
                           + " The bed is flat here."),
}
PROBING = ("probing", "Probing. Not tested: " + NOT_TESTED)
CHANGER = re.compile(r"_*MMU(_.*)?|T(\d+)")


class QuickLook:
    def __init__(self, config):
        self.printer = config.get_printer()
        if self.printer.get_start_args().get("debugoutput") is None:
            raise config.error("[dw_quicklook] only works in Klipper's batch mode")
        self.out = open(config.get("notes", "/tmp/notes.jsonl"), "w")
        self.saved = 0.
        self.doing = None
        self.toolhead = None
        self.position = 0
        self.stopped = False
        self.boards = {}
        for section in [config.getsection("mcu")] + config.get_prefix_sections("mcu "):
            name = section.get_name().split(None, 1)[-1]
            self.boards[name] = [section.get("serial", None), section.get("canbus_uuid", None)]
        on = self.printer.register_event_handler
        on("klippy:ready", self.ready)
        on("toolhead:set_position", self.moved)
        on("homing:homing_move_begin", self.homing_begin)
        on("homing:homing_move_end", self.homing_end)
        on("gcode:request_restart", self.end)

    def note(self, *what):
        self.out.write(json.dumps(what) + "\n")

    def save(self):
        if time.monotonic() - self.saved > .2:
            self.out.flush()
            self.saved = time.monotonic()

    # Setting up
    def ready(self):
        look_up = self.printer.lookup_object
        self.toolhead = look_up("toolhead")
        self.gcode = look_up("gcode")
        settings = look_up("configfile").get_status(0.)["settings"]
        self.note_steppers(settings)
        self.watch_time()
        self.watch_heaters()
        self.watch_part_fan()
        self.watch_commands()
        self.watch_file()
        mesh = look_up("bed_mesh", None)
        if mesh is not None:
            use = mesh.set_mesh
            mesh.set_mesh = lambda _mesh: use(None)
        self.note("ready")
        self.out.flush()

    def note_steppers(self, settings):
        steppers = list(self.toolhead.get_kinematics().get_steppers())
        extruder = getattr(self.toolhead.get_extruder(), "extruder_stepper", None)
        if extruder is not None:
            steppers.append(extruder.stepper)
        self.moving = []
        for s in steppers:
            mcu, name = s.get_mcu(), s.get_name()
            board = mcu.get_name().split(None, 1)[-1]
            if mcu not in self.moving:
                self.moving.append(mcu)
                self.note("board", board, *self.boards[board])
            # The driver's current, whichever driver it is
            amps = [v.get("run_current") for k, v in settings.items()
                    if k.startswith("tmc") and k.split(None, 1)[-1] == name.lower()]
            self.note("stepper", board, s.get_oid(), s._step_pin,
                      settings[name.lower()]["microsteps"], (amps + [None])[0])

    # Time: everything up to the last flush has been sent, and everything after it is later
    def watch_time(self):
        self.flushed = 0.
        self.pings = []
        for mcu in self.moving:
            ping = mcu.lookup_command("debug_ping data=%*s", mcu.alloc_command_queue())
            self.pings.append((mcu, ping))
        queuing = self.printer.lookup_object("motion_queuing", None)
        if queuing is not None:
            queuing.register_flush_callback(lambda flush, _steps: self.flush(flush))
            return
        main = self.printer.lookup_object("mcu")
        flush_moves = main.flush_moves

        def flush(print_time, *args):
            self.flush(print_time)
            flush_moves(print_time, *args)
        main.flush_moves = flush

    def flush(self, print_time):
        for mcu, ping in self.pings:
            clock = max(0, int(mcu.print_time_to_clock(self.flushed)))
            # Sorted by this clock among the steps, so it goes after all of the last flush
            ping.send([MAGIC + struct.pack("<Q", clock)], reqclock=clock + 1)
        self.note("until", self.flushed)
        self.flushed = max(self.flushed, print_time)
        self.save()

    def when_reached(self, *what):
        self.toolhead.register_lookahead_callback(lambda t: self.note(what[0], t, *what[1:]))

    # Temperatures and the part fan
    def watch_heaters(self):
        heaters = self.printer.lookup_object("heaters")
        for name, heater in heaters.heaters.items():
            self.watch_heater(name, heater)
        set_temperature = heaters.set_temperature

        def wait_too(heater, temp, wait=False):
            set_temperature(heater, temp, wait)
            if wait and temp:
                self.skip_wait("Waiting until the %s reaches %.0f \u00b0C."
                               % (self.heater_name(heater), temp))
        heaters.set_temperature = wait_too
        wrap = self.wrap_command
        wrap("TEMPERATURE_WAIT", lambda run, gcmd: (
            run(gcmd), self.skip_wait("Waiting for a temperature.")))

    def heater_name(self, heater):
        bed = self.printer.lookup_object("heater_bed", None)
        return "bed" if bed is not None and heater is bed.heater else "nozzle"

    def watch_heater(self, name, heater):
        set_temp = heater.set_temp

        def set_it(degrees):
            set_temp(degrees)
            self.when_reached("heat", name, degrees)
        heater.set_temp = set_it

    def skip_wait(self, text):
        t = self.toolhead.get_last_move_time()
        self.note("skip", t, t, "heating", text + " Skipped: it counts as hot already.")

    def watch_part_fan(self):
        fan = self.printer.lookup_object("fan", None)
        if fan is None:
            return
        pwm = fan.fan.mcu_fan
        set_pwm = pwm.set_pwm

        def set_it(print_time, value, *args):
            self.note("fan", print_time, value)
            set_pwm(print_time, value, *args)
        pwm.set_pwm = set_it

    # Commands that mean something else in batch mode
    def wrap_command(self, name, call):
        run = self.gcode.gcode_handlers.get(name)
        if run is not None:
            self.gcode.gcode_handlers[name] = lambda gcmd: call(run, gcmd)

    def watch_commands(self):
        for name, what in SKIPPED.items():
            self.wrap_command(name, lambda run, gcmd, what=what: self.skipping(what, run, gcmd))
        if self.printer.lookup_object("mmu", None) is None:
            return
        self.note("changer")
        for name in list(self.gcode.gcode_handlers):
            found = CHANGER.fullmatch(name)
            if found:
                tool = found.group(2)
                self.wrap_command(name, lambda run, gcmd, tool=tool: self.change_tool(tool))

    def change_tool(self, tool):
        if tool is not None:
            t = self.toolhead.get_last_move_time()
            self.note("tool", t, int(tool))
            self.note("skip", t, t, "changing filament",
                      "Changing to filament T%s. Skipped: the lanes are left out." % (tool,))

    def skipping(self, what, run, gcmd):
        if self.doing is not None:
            return run(gcmd)
        self.doing, start = what, self.toolhead.get_last_move_time()
        self.note("untested", start, True)
        try:
            run(gcmd)
        finally:
            self.doing, end = None, self.toolhead.get_last_move_time()
            self.note("untested", end, False)
            self.note("skip", start, end, *what)

    # Homing and probing moves: they go nowhere, and Klipper says where the nozzle is afterwards
    def moved(self):
        if self.toolhead is None:
            return
        self.note("at", self.toolhead.print_time, *self.toolhead.get_position()[:3])

    def homing_begin(self, _move):
        self.began = self.toolhead.get_last_move_time()
        self.note("drop", self.began)
        if self.doing is None:
            self.note("untested", self.began, True)

    def homing_end(self, _move):
        t = self.toolhead.get_last_move_time()
        self.note("keep", t)
        if self.doing is None:
            self.note("untested", t, False)
            self.note("skip", self.began, t, *PROBING)

    # Where in the file each move came from. Klipper hands over the file's lines in batches; they're
    # split so that there's a note every few lines and at each layer.
    def watch_file(self):
        run = self.gcode._process_commands

        def commands(lines, need_ack=True):
            if not need_ack:  # a macro's
                return run(lines, need_ack)
            start = 0
            for i, line in enumerate(lines):
                layer = line.startswith(LAYER)
                if layer or i - start == LINES_PER_NOTE:
                    self.run_lines(run, lines[start:i])
                    start = i
                    if layer:
                        self.when_reached("layer", self.position)
            self.run_lines(run, lines[start:])
        self.gcode._process_commands = commands

        # A refused command ends a print. In batch mode Klipper ends too, but only after the lines it
        # has already read, and without sending the last moves before that command.
        respond_error = self.gcode._respond_error

        def refused(message):
            if self.stopped:
                return
            self.stopped = True
            self.gcode.gcode_handlers, self.gcode.cmd_default = {}, lambda gcmd: None
            t = self.toolhead.get_last_move_time()
            self.note("refused", t, self.position, message.strip())
            self.toolhead.dwell(.5)
            self.toolhead.wait_moves()
            self.end(t)
            respond_error(message)
        self.gcode._respond_error = refused

    def run_lines(self, run, lines):
        def one_by_one():
            for line in lines:
                yield line  # Klipper has run it when it asks for the next
                self.position += len(line) + 1
        run(one_by_one())
        self.when_reached("file", self.position)

    def end(self, print_time):
        self.note("end", print_time)
        self.out.flush()


def load_config(config):
    return QuickLook(config)
