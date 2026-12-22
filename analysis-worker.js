"use strict";
importScripts("spectrum.js");

self.onmessage = ({data: {samples, sampleRate}}) => {
  const analysis = RingSpectrum.analyzeFile(samples, sampleRate);
  let frame = analysis.next();
  while (!frame.done) {
    self.postMessage({progress: frame.value});
    frame = analysis.next();
  }
  self.postMessage({result: frame.value}, [frame.value.data.buffer, frame.value.rms.buffer]);
};
