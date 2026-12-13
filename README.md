# USB Mic Scope

Browser oscilloscope for a Raspberry Pi Pico USB microphone. Open the published HTTPS page, select the USB input if prompted and press **Start**. The top-right label shows the loaded web version and source revision. [Oscilloscope](https://vasya-zh.github.io/usb-mic-web-scope/)

[EMF Resonator Lab](https://vasya-zh.github.io/usb-mic-web-scope/resonator.html) processes the USB input in real time with four musical modes and an input/output spectrum.

Both stereo channels are shown by default. **Ch 1** and **Ch 2** toggle their traces, FFT spectra and monitoring independently. **Frequency** reports the strongest non-DC FFT peak. **Ch 2 offset** starts at the measured peak amplitude of channel 2 and can be adjusted with the slider below the plot. **Monitor** plays selected stereo channels on the left and right of a stereo system output. **Stop** freezes the plot and releases the input.

**USB Mic Scope ADC 2ch** and **USB Mic Scope ADC 2ch L** show nominal voltages based on a 3.3 V reference. **Check USB Mic Scope by ID** measures both channels' levels and relative phase with an external 1 kHz tone. [Diagnostic](https://vasya-zh.github.io/usb-mic-web-scope/usb-diagnostic.html)

Known ADC limitations include about −59 dB of coupling from GPIO26 to GPIO27 at 1 and 2 kHz in a bench setup with the quiet input biased through a potentiometer. Coupling depends on the wiring and source impedance. The standard build retains its 2.08 µs sampling offset. The **L** build compensates for that offset and attenuates Ch 2 by about 0.30 dB at 20 kHz relative to Ch 1.

**USB Mic Scope 6ch** sends six test tones from 1 to 6 kHz. The diagnostic counts the independent tones the browser receives. Chrome on Windows returned two mixed channels for this profile in the bench test.

**USB Mic Scope 3x Stereo** sends pairs A (1/2 kHz), B (3/4 kHz), and C (5/6 kHz). Chrome on Windows captured all three pairs simultaneously. [Three stereo inputs test](https://vasya-zh.github.io/usb-mic-web-scope/three-stereo.html)

To publish the web app with GitHub Pages, choose **Settings → Pages → Deploy from a branch → main → /docs**.

