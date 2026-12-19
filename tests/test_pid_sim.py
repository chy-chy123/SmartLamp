import time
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
    def test_day_jump_discards_backlog_and_resumes_200ms_cadence(self):
        clock = FakeClock()
        sim = PidSimulator(clock)
        clock.advance(86400.0)
        start = time.perf_counter()
        steps = sim.tick()
        self.assertLess(time.perf_counter() - start, 0.1)
        self.assertEqual(steps, 50)
        self.assertEqual(sim.tick(clock.advance(0.199)), 0)
        self.assertEqual(sim.tick(clock.advance(0.001)), 1)
        sim.apply_event("dark")
        for _ in range(100):
            self.assertEqual(sim.tick(clock.advance(PERIOD_SECONDS)), 1)
        self.assertLess(abs(sim.current_lux - sim.target_lux), 15)
        self.assertEqual(sim.tick(clock.advance(60), max_steps=3), 3)
        self.assertEqual(sim.tick(), 0)

    def test_deadband_prevents_brightness_jitter(self):
        clock = FakeClock()
        sim = PidSimulator(clock=clock)
        sim.set_lamp(power=True, mode="AUTO", brightness=50, target_lux=500)
        sim.ambient_lux = 514 - 800 * 0.5 ** 2.2
        sim.current_lux = sim._measure_lux()

        starting_brightness = sim.brightness
        sim.step()

        self.assertAlmostEqual(sim.current_lux, 514)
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
        sim.set_lamp(cct=4600)
        mixed = sim.pwm_split()
        self.assertGreater(mixed["warm"], 0)
        self.assertGreater(mixed["cool"], 0)
        self.assertAlmostEqual(sum(warm.values()), sum(mixed.values()), places=4)
        self.assertAlmostEqual(sum(cool.values()), sum(mixed.values()), places=4)
        sim.set_lamp(power=False)
        self.assertEqual(sum(sim.pwm_split().values()), 0)

    def test_mode_presets_and_focus_pid(self):
        sim = PidSimulator()
        sim.set_lamp(mode="FOCUS")
        self.assertEqual((sim.cct, sim.target_lux), (5200, 600))
        sim.apply_event("dark")
        for _ in range(100):
            sim.step()
        self.assertLessEqual(abs(sim.current_lux - 600), 15)
        sim.set_lamp(mode="NIGHT")
        self.assertEqual((sim.brightness, sim.cct), (18, 2700))
        sim.step()
        self.assertEqual(sim.brightness, 18)
        sim.set_lamp(mode="NIGHT", brightness=24, cct=3000, target_lux=300)
        # BRIGHT is applied before MODE. Only a subsequent BRIGHT can override NIGHT.
        self.assertEqual((sim.brightness, sim.cct, sim.target_lux, sim.mode), (18, 3000, 300, "NIGHT"))
        sim.set_lamp(brightness=24)
        self.assertEqual(sim.mode, "MANUAL")
        self.assertEqual((sim.brightness, sim.cct, sim.target_lux), (24, 3000, 300))
        sim.set_lamp(mode="MANUAL")
        self.assertEqual((sim.brightness, sim.cct, sim.target_lux), (24, 3000, 300))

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
