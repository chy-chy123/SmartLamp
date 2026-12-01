import unittest

import _smartlamp_test_path
from backend.pid_sim import PERIOD_SECONDS, PidSimulator


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds
        return self.now


class PidSimulatorTests(unittest.TestCase):
    def test_deadband_prevents_brightness_jitter(self):
        clock = FakeClock()
        sim = PidSimulator(clock=clock)
        sim.set_lamp(power=True, mode="AUTO", brightness=50, target_lux=500)
        sim.ambient_lux = 114
        sim.current_lux = sim._measure_lux()

        starting_brightness = sim.brightness
        sim.step()

        self.assertEqual(sim.current_lux, 514)
        self.assertEqual(sim.brightness, starting_brightness)

    def test_clock_drives_200ms_steps_and_converges_after_ambient_changes(self):
        clock = FakeClock()
        sim = PidSimulator(clock=clock)
        self.assertEqual(sim.tick(clock.now), 0)

        def run_for(seconds):
            steps = round(seconds / PERIOD_SECONDS)
            for _ in range(steps):
                sim.tick(clock.advance(PERIOD_SECONDS))

        run_for(20)
        self.assertLessEqual(abs(sim.current_lux - sim.target_lux), 15)
        sim.apply_event("dark")
        run_for(20)
        self.assertLessEqual(abs(sim.current_lux - sim.target_lux), 15)
        sim.apply_event("bright")
        run_for(20)
        self.assertLessEqual(abs(sim.current_lux - sim.target_lux), 15)

    def test_cct_distributes_pwm_and_gamma_corrects_both_channels(self):
        sim = PidSimulator()
        sim.set_lamp(brightness=80, cct=2700)
        warm = sim.pwm_split()
        self.assertGreater(warm["warm"], 0)
        self.assertEqual(warm["cool"], 0)
        sim.set_lamp(cct=6500)
        cool = sim.pwm_split()
        self.assertEqual(cool["warm"], 0)
        self.assertEqual(cool["cool"], warm["warm"])
        sim.set_lamp(cct=4200)
        mixed = sim.pwm_split()
        self.assertGreater(mixed["warm"], 0)
        self.assertGreater(mixed["cool"], 0)

    def test_events_update_ambient_presence_and_pinch(self):
        sim = PidSimulator()
        sim.apply_event("dark")
        self.assertEqual(sim.ambient_lux, 35)
        sim.apply_event("toggle_presence")
        self.assertFalse(sim.presence)
        sim.apply_event("pinch_demo", 42)
        self.assertEqual(sim.brightness, 42)
        self.assertEqual(sim.mode, "MANUAL")
        with self.assertRaises(ValueError):
            sim.apply_event("unknown")


if __name__ == "__main__":
    unittest.main()
