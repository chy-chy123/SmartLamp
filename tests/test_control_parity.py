"""Compare all control points with the actual protocol.c executable."""
import subprocess
import sys
from backend.pid_sim import PidSimulator


def trajectory():
    now = 0
    sim = PidSimulator(lambda: now)
    result = []
    def point(ms, seated, **cmd):
        nonlocal now
        now = ms / 1000
        if cmd:
            sim.set_lamp(**cmd)
        if sim.presence != seated:
            sim.apply_event('toggle_presence')
        sim.tick()
        result.append(f'{ms} {int(sim.power)} {int(sim.presence)} {sim.brightness} {sim.cct} {sim.mode} {sim.target_lux}')
    point(0,False,mode='MANUAL')
    point(59900,False)
    point(60000,False)
    point(61000,True)
    point(62000,False)
    point(122000,False)
    point(122010,False,power=False)
    point(123000,True)
    point(123010,True,power=True)
    point(123020,True,brightness=90,mode='NIGHT')
    point(123030,True,mode='FOCUS')
    point(123040,True,cct=5300)
    point(123050,True,brightness=33)
    return result


def test_f3_trajectory():
    rows = trajectory()
    assert [row.split()[1] for row in rows[:9]] == list('110110001')
    assert rows[9].endswith('18 2700 NIGHT 500')
    assert rows[-1].endswith('33 5300 MANUAL 600')


if __name__ == '__main__':
    c = subprocess.check_output([sys.argv[1]], text=True).splitlines()
    py = trajectory()
    for left, right in zip(c,py):
        print('C:',left,'Demo:',right, 'OK' if left == right else 'DIFF')
    assert c == py


def test_f3_fixed_step_matches_original_61_second_probe():
    sim = PidSimulator(clock=lambda:0)
    sim.apply_event('toggle_presence')
    for _ in range(299):
        sim.step()
    assert sim.power
    sim.step()
    assert not sim.power
    for _ in range(5):
        sim.step()
    assert not sim.power
    sim.apply_event('toggle_presence')
    assert sim.power
