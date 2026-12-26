pub struct ForegroundClock {
    last: Option<f64>,
    visible: bool,
    speed: f64,
}

impl Default for ForegroundClock {
    fn default() -> Self {
        Self {
            last: None,
            visible: true,
            speed: 1.0,
        }
    }
}

impl ForegroundClock {
    pub fn set_foreground(&mut self, visible: bool) {
        self.visible = visible;
        self.last = None;
    }
    pub fn sample(&mut self, now: f64) -> Result<f64, &'static str> {
        if !now.is_finite() || now < 0.0 {
            return Err("invalid animation timestamp");
        }
        if !self.visible {
            self.last = None;
            return Ok(0.0);
        }
        let Some(last) = self.last else {
            self.last = Some(now);
            return Ok(0.0);
        };
        if now < last {
            return Err("animation clock moved backwards");
        }
        // Presentation seconds = foreground milliseconds / 1000 * selected speed.
        let elapsed = (now - last) / 1000.0 * self.speed;
        self.last = Some(now);
        Ok(elapsed)
    }
    pub fn change_speed(&mut self, now: f64, speed: f64) -> Result<f64, &'static str> {
        if ![1.0, 2.0, 4.0].contains(&speed) {
            return Err("invalid quest speed");
        }
        let elapsed = self.sample(now)?;
        self.speed = speed;
        Ok(elapsed)
    }
}
