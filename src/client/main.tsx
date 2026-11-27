import React from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { DisplayPage } from './pages/DisplayPage'
import { ControllerPage } from './pages/ControllerPage'
import './styles.css'

const root = createRoot(document.getElementById('root')!)

root.render(
  <React.StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<DisplayPage />} />
        <Route path="/controller" element={<ControllerPage />} />
      </Routes>
    </BrowserRouter>
  </React.StrictMode>
)