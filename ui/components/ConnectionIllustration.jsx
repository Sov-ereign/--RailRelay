import React from 'react';
import kidSafeImg from '../assets/kid_winter.jpg';
import kidTightImg from '../assets/kid_tight.jpg';
import kidMissedImg from '../assets/kid_missed.jpg';

const ILLUSTRATIONS = {
  safe: kidSafeImg,
  tight: kidTightImg,
  missed: kidMissedImg,
};

export default function Traveller({ tone }) {
  const src = ILLUSTRATIONS[tone] || ILLUSTRATIONS.tight;
  return (
    <img
      className="traveller traveller-img"
      src={src}
      alt=""
      aria-hidden="true"
      decoding="async"
    />
  );
}
