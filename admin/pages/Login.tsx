import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../App';
import { api } from '../api';

/** 从 /admin/login?next=/ 登录后回到 3D 小屋；不传就回到控制台首页。 */
function nextTarget(): string | null {
  const value = new URLSearchParams(window.location.search).get('next');
  return value && value.startsWith('/') && !value.startsWith('//') ? value : null;
}

export default function Login() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const { setUser } = useAuth();
  const navigate = useNavigate();

  return (
    <div className="center-screen">
      <form
        className="login-card"
        onSubmit={async (event) => {
          event.preventDefault();
          setError('');
          try {
            const me = await api.login(username, password);
            setUser(me);
            const target = nextTarget();
            if (target) window.location.assign(target);
            else navigate('/');
          } catch {
            setError('账号或密码不正确');
          }
        }}
      >
        <h1>Meow House</h1>
        <p className="muted">登录后看看猫咪们在忙什么</p>
        <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="账号" />
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="密码"
        />
        {error && <div className="error">{error}</div>}
        <button type="submit">进入屋子</button>
      </form>
    </div>
  );
}
