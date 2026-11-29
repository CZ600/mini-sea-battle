import { useState } from 'react';
import {
  getGraphicsQuality, setGraphicsQuality, GRAPHICS_QUALITY_PRESETS, GRAPHICS_QUALITY_LABELS,
} from '../game/graphics_settings.js';

// 画质档位说明（显示在按钮下方）。
const QUALITY_HINTS = {
  auto: '按机器性能自动选择，帧率不足时逐级降档',
  high: '高动态范围光照、4 倍抗锯齿、海面倒影、高精度阴影、辉光',
  medium: '高动态范围光照、海面倒影、阴影、辉光（更省显卡）',
  low: '只保留阴影，最省显卡',
};

// 画质按钮：选中的用主题色实底，其余是描边的暗色按钮。
const qualityBtnStyle = (active) => ({
  margin: 0,
  padding: '7px 14px',
  fontSize: 13,
  letterSpacing: 1,
  border: `1px solid ${active ? 'transparent' : 'rgba(255,255,255,0.14)'}`,
  borderRadius: 8,
  background: active ? 'var(--accent)' : 'rgba(255,255,255,0.06)',
  color: active ? '#0a1f30' : 'var(--text-primary)',
  fontWeight: active ? 'bold' : 'normal',
  cursor: 'pointer',
});

export default function SettingsPanel({
  visible,
  bgmVolume,
  sfxVolume,
  muted,
  onBgmVolumeChange,
  onSfxVolumeChange,
  onMutedChange,
  onClose,
}) {
  // 画质档位直接读写 graphics_settings（本地持久化），渲染管线订阅它的变化，
  // 不需要经过上层的 props。
  const [quality, setQualityState] = useState(getGraphicsQuality);
  if (!visible) return null;

  const pct = (v) => `${Math.round(v * 100)}%`;
  const chooseQuality = (q) => {
    setGraphicsQuality(q);
    setQualityState(q);
  };

  return (
    <div id="settings-panel" className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <button className="settings-close-btn" onClick={onClose} aria-label="关闭">×</button>
        <h2 className="modal-title">设置</h2>

        <div className="settings-row settings-mute-row">
          <span className="settings-label">{muted ? '🔇 已静音' : '🔊 静音'}</span>
          <button
            className={`menu-btn secondary ${muted ? 'active' : ''}`}
            onClick={() => onMutedChange(!muted)}
          >
            {muted ? '取消静音' : '静音'}
          </button>
        </div>

        <div className="settings-row">
          <span className="settings-label">🖥 画质</span>
          <div role="group" aria-label="画质" style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            {GRAPHICS_QUALITY_PRESETS.map((q) => (
              <button
                key={q}
                type="button"
                style={qualityBtnStyle(quality === q)}
                aria-pressed={quality === q}
                onClick={() => chooseQuality(q)}
              >
                {GRAPHICS_QUALITY_LABELS[q]}
              </button>
            ))}
          </div>
          <div style={{ color: 'var(--text-tertiary)', fontSize: 12, marginTop: 6 }}>
            {QUALITY_HINTS[quality]}
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-header">
            <span className="settings-label">🎵 背景音</span>
            <span className="settings-value">{muted ? '0%' : pct(bgmVolume)}</span>
          </div>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={bgmVolume}
            disabled={muted}
            onChange={(e) => onBgmVolumeChange(parseFloat(e.target.value))}
          />
        </div>

        <div className="settings-row">
          <div className="settings-row-header">
            <span className="settings-label">💥 游戏音效</span>
            <span className="settings-value">{muted ? '0%' : pct(sfxVolume)}</span>
          </div>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={sfxVolume}
            disabled={muted}
            onChange={(e) => onSfxVolumeChange(parseFloat(e.target.value))}
          />
        </div>

        <div className="modal-actions">
          <button className="menu-btn" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
