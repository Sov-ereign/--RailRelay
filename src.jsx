import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './ui/App.jsx';
import './ui/style.css';
import { initializeNativeShell } from './ui/platform/native.js';
initializeNativeShell();
createRoot(document.getElementById('root')).render(<React.StrictMode><App /></React.StrictMode>);
